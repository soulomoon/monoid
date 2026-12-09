import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { inputsByGit, inputsOf } from "../scripts/native.ts";

// The Pion station's real-process closed loop (G3, station/side/pion-station-sessions-host-e2e.test.ts) as a merge
// check: scripts/check.sh's part station runs it (pipeline.yml's check-base, in gate.needs) for a change to what it
// runs, with the binaries it runs planned by scripts/plan.sh. And pionc's CAS kept per job (.github/actions/pion-cas).

const root = fileURLToPath(new URL("..", import.meta.url));
const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
const pipeline = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");

const quoted = (name: string) => {
  const m = new RegExp(`^ *${name}='(.*)'$`, "m").exec(check);
  assert.ok(m, `scripts/check.sh says ${name}`);
  return m[1]!;
};
const g3Paths = quoted("g3_paths");
const g3But = quoted("g3_paths_but");
// (as check.sh's touches_but asks it: grep -E, not JavaScript's regular expressions)
const g3 = (path: string) =>
  spawnSync("sh", ["-c", 'printf "%s\\n" "$1" | grep -E "$2" | grep -qvE "$3"', "_", path, g3Paths, g3But]).status === 0;
const plan = (path: string) => {
  const run = spawnSync("bash", [join(root, "scripts/plan.sh")], {
    input: `${path}\n`, encoding: "utf8", env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push" },
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(run.stdout.trim().split("\n").map((l) => l.split("=", 2) as [string, string]));
};

// [changed path, runs G3, plan's station (station-pion:linux-x64 and pion-reader:linux-x64 built when missing)]
const cases: [string, boolean, boolean][] = [
  ["pion/station-main/packages/station_cli/src/cli.pion", true, true],
  ["pion/station-main/packages/station_sessions_host/src/actors_host.pion", true, true],
  ["pion/station-main/pion.lock", true, true],
  ["pion/station-host/scripts/build.sh", true, true],
  ["pion/station-host/pion.lock", true, true],
  ["pion/station-host/host_sessions/src/member_reads.pion", true, true],
  ["pion/station/packages/js_json/src/date_and_ops.pion", true, true],
  ["pion/station/TOOLCHAIN", true, true],
  ["pion/station/scripts/ensure-pionc.sh", true, true],
  ["pion/rules/packages/lock/src/lock.pion", true, true],
  ["pion/sched/packages/sched_core/src/decide.pion", true, true],
  ["pion/base/packages/base_codec/src/codec.pion", true, true],
  ["station/native/runner/src/main.rs", true, true],
  ["station/native/mesh/src/lib.rs", true, true],
  ["client/shell/src/lib.rs", true, true],
  ["libs/mesh-transport/src/lib.rs", true, true],
  ["client/i18n/catalog/en/station.json", true, true],
  // (the binaries' keys do not read the test: they come from the release, published by main)
  ["station/side/pion-station-sessions-host-e2e.test.ts", true, false],
  ["station/test/sessions-host-ops.json", true, false],
  // (their own unit tests run in pion-station-main.yml's and pion-station.yml's jobs; their notes run nothing)
  ["pion/station-main/packages/station_cli/src/station_cli_test.pion", false, false],
  ["pion/station/packages/js_json/src/js_json_test.pion", false, false],
  ["pion/station-main/AGENTS.md", false, false],
  ["pion/station-host/AGENTS.md", false, false],
  ["pion/station-host/tests/e2e/comma-worker.test.ts", false, false],
  ["station/side/pion-station-e2e.test.ts", false, false],
  ["client/core-ts/src/core.ts", false, false],
];

test("G3 runs for every change to what it runs, and plan builds the binaries a change gives new keys", () => {
  for (const [path, runs, station] of cases) {
    assert.equal(g3(path), runs, `G3 for ${path}`);
    assert.equal(plan(path).station, String(station), `plan's station for ${path}`);
  }
});

test("G3 runs for a change to any file the binaries it runs are built from (scripts/native.ts's inputs)", () => {
  // (in one grep: every input file of station-pion, pion-reader, the shell they link, mesh and runner g3_paths leaves
  // out, or g3_paths_but takes back)
  const files = [...new Set(["station-pion", "pion-reader", "shell-station", "mesh", "runner"]
    .flatMap((part) => inputsByGit(inputsOf(part)).map(([file]) => file)))];
  assert.ok(files.length > 500, `${files.length} input files`);
  const run = spawnSync("sh", ["-c", '{ grep -vE "$1"; } ; true', "_", g3Paths], { input: `${files.join("\n")}\n`, encoding: "utf8" });
  const missed = run.stdout.split("\n").filter(Boolean);
  const taken = spawnSync("sh", ["-c", 'grep -E "$1" || true', "_", g3But], { input: `${files.join("\n")}\n`, encoding: "utf8" })
    .stdout.split("\n").filter(Boolean);
  assert.deepEqual(missed, [], "inputs G3 does not run for");
  assert.deepEqual(taken, [], "inputs g3_paths_but leaves out");
  for (const file of files.filter((_, i) => i % 50 === 0)) assert.ok(g3(file), file);
});

test("G3 runs in check-base, in gate.needs, with the binaries this run built and the sessions host on", () => {
  const job = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };
  const gate = /needs: \[([^\]]+)\]/.exec(job("gate"))![1]!.split(",").map((s) => s.trim());
  assert.ok(gate.includes("check-base"), "gate waits for check-base");
  const base = job("check-base");
  assert.match(base, /STILLFAIL_CHECK_PART: station core/);
  assert.match(base, /uses: \.\/\.github\/actions\/natives\n/);
  assert.match(base, /if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-build-linux\.result\) && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives-readers-linux\.result\) \}\}/);
  const baseNeeds = /needs: \[([^\]]+)\]/.exec(base)![1]!.split(",").map((s) => s.trim());
  assert.deepEqual(baseNeeds, ["plan", "natives-build-linux", "natives-readers-linux"]);
  // (a branch's natives: what station=true wants of Linux, and the runner and mesh always)
  const want = /if grep -qE '\^station=true\$' "\$RUNNER_TEMP\/plan"; then\n\s+want="\$want ([^"]+)"/.exec(pipeline);
  assert.ok(want, "plan's natives step wants the station's parts when station=true");
  for (const part of ["pion-reader:linux-x64", "station-pion:linux-x64"]) assert.ok(want[1]!.split(" ").includes(part), part);
  const branch = /^ {2}BRANCH_NATIVES: (.+)$/m.exec(pipeline)![1]!.split(" ");
  for (const part of ["runner:linux-x64", "mesh:linux-x64"]) assert.ok(branch.includes(part), part);
  // (the step: every binary it runs by native.ts, the sessions host said on, the leak guard of station tests, 15 s)
  const step = check.split("\n").find((l) => l.includes('remembered "tests: Pion station sessions host (G3)"'));
  assert.ok(step, "check.sh runs G3");
  assert.match(step, /\bpart station\b|after station/);
  assert.match(step, /STILLFAIL_PION_SESSIONS_HOST=1 STILLFAIL_STATION_HOST=1 node \.\.\/scripts\/native\.ts run mesh runner pion-reader station-pion -- /);
  assert.match(step, /--import \.\/test\/setup-env\.mjs --test --test-reporter=tap --test-timeout=15000 side\/pion-station-sessions-host-e2e\.test\.ts > "\$tap"/);
  assert.match(step, /grep -qx "# skipped 0" "\$tap" \|\| \{/);
  assert.match(check, /if part station && \[ -n "\$g3_host" \] && touches_but "\$g3_paths" "\$g3_paths_but"; then/);
});

test("every job that restores pionc's CAS saves its own slot after, bounded, and no two jobs share one", () => {
  for (const file of ["pipeline.yml", "pion-station-main.yml"]) {
    const yml = readFileSync(join(root, ".github/workflows", file), "utf8");
    // (a step: from its "      - " to the next one's; the CAS's are those using the action)
    const steps = yml.split(/\n(?= {6}- )/).filter((s) => /^ {8}uses: \.\/\.github\/actions\/pion-cas$|^ {6}- uses: \.\/\.github\/actions\/pion-cas$/m.test(s));
    const restores = new Map<string, number>(), saves = new Map<string, number>();
    for (const s of steps) {
      const m = /with: \{ (mode: save, )?slot: (?:"([^"]+)"|([^,} ]+))/.exec(s);
      assert.ok(m, `${file}: a pion-cas step says its slot\n${s}`);
      const into = m[1] ? saves : restores, slot = m[2] ?? m[3]!;
      into.set(slot, (into.get(slot) ?? 0) + 1);
      if (m[1]) {
        assert.match(s, /timeout-minutes: 1\n/, `${file}: a save is bounded\n${s}`);
        assert.match(s, /if: always\(\) && !cancelled\(\)/, `${file}: a save runs after a failed build too\n${s}`);
        assert.match(s, /key: "\$\{\{ steps\.pion-cas\.outputs\.key \}\}", hit: "\$\{\{ steps\.pion-cas\.outputs\.hit \}\}"/, `${file}: a save takes restore's key\n${s}`);
      } else {
        assert.match(s, /id: pion-cas\n/, `${file}: a restore is the step its save reads\n${s}`);
      }
    }
    assert.ok(restores.size > 0, `${file} keeps pionc's CAS`);
    assert.deepEqual([...saves.keys()].sort(), [...restores.keys()].sort(), `${file}: a save for every restore`);
    // (hosted build/reader steps are YAML anchors shared across natives-build-linux/natives-build and the 5 reader/harness
    // jobs: plan builds a target's Pion parts in one of those jobs a run, never two)
    for (const [slot, n] of [...restores, ...saves]) assert.equal(n, 1, `${file}: slot ${slot} once`);
  }
  // (main alone saves: a branch's entries pushed others out of a full cache and were evicted in minutes themselves)
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  assert.match(action, /if \[ "\$GITHUB_REF" != refs\/heads\/main \]; then\n\s+echo "pion-cas: not saving on a branch/);
});

test("pion-cas scopes station-host git checkouts & sources separately, verifies subdir manifests, and drops bare repos/", () => {
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  assert.match(action, /HOST_SOURCES: \$\{\{ hashFiles\([^)]*'pion\/station-host\/\*\*'/);
  assert.match(action, /HOST_GIT_LOCKS: \$\{\{ hashFiles\('pion\/station-host\/pion\.lock', 'pion\/station-host\/\*\*\/pion\.lock'\)/);

  const extractStepRun = (stepId: string) => {
    const marker = `    - id: ${stepId}\n`;
    const start = action.indexOf(marker);
    assert.ok(start >= 0, `action.yml has step ${stepId}`);
    const rest = action.slice(start + marker.length);
    const nextStep = rest.search(/\n    - /);
    const block = nextStep < 0 ? rest : rest.slice(0, nextStep);
    const runIdx = block.indexOf("\n      run: |\n");
    assert.ok(runIdx >= 0, `step ${stepId} has run block`);
    return block
      .slice(runIdx + "\n      run: |\n".length)
      .split("\n")
      .map((l) => (l.startsWith("        ") ? l.slice(8) : l))
      .join("\n");
  };

  const keyScript = extractStepRun("key");
  const gitBudgetScript = extractStepRun("git-budget");

  const runKey = (slot: string, parts = "", cwd = root) => {
    const tmp = mkdtempSync(join(tmpdir(), "pion-cas-key-"));
    try {
      const ghEnv = join(tmp, "env");
      const ghOut = join(tmp, "out");
      writeFileSync(ghEnv, "");
      writeFileSync(ghOut, "");
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", keyScript], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_ENV: ghEnv,
          GITHUB_OUTPUT: ghOut,
          SLOT: slot,
          SEED: "",
          PARTS: parts,
          TOOLCHAIN: "a".repeat(64),
          SOURCES: "1".repeat(64),
          HOST_SOURCES: "2".repeat(64),
          GIT_LOCKS: "3".repeat(64),
          HOST_GIT_LOCKS: "4".repeat(64),
        },
      });
      assert.equal(res.status, 0, res.stderr);
      return Object.fromEntries(
        readFileSync(ghOut, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => {
            const i = l.indexOf("=");
            return [l.slice(0, i), l.slice(i + 1)];
          }),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  for (const [slot, parts] of [
    ["station-host", ""],
    ["pipeline-station-host-macos", ""],
    ["natives-mac-station-pion-darwin-arm64", ""],
    ["natives-linux-x64", "pion-reader:linux-x64 station-pion:linux-x64"],
  ] as const) {
    const out = runKey(slot, parts);
    assert.equal(out.git_scope, "host", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-host-v1-");
    assert.equal(out.git_seed_prefix, "pion-station-git-v1-");
    assert.equal(out.git_key, `pion-station-git-host-v1-${"4".repeat(64)}`);
    assert.ok(out.key!.endsWith(`-${"2".repeat(64)}`), `${slot} uses HOST_SOURCES`);
    // Matches cache_prune.mbt's `k.has_prefix("pion-station-git-") && n >= 4 && is_version_tag(parts[n - 1])`
    assert.match(out.git_prefix!, /^pion-station-git-[a-z-]+-v\d+-$/);
  }

  for (const [slot, parts] of [
    ["main-unit-linux-x64", ""],
    ["station-test-harness-linux-x64", ""],
    ["natives-mac-reader-darwin-arm64", ""],
    ["natives-linux-x64", "harness:linux-x64"],
    ["natives-linux-x64", "pion-reader:linux-x64"],
  ] as const) {
    const out = runKey(slot, parts);
    assert.equal(out.git_scope, "station", `${slot} (${parts}) scope`);
    assert.equal(out.git_prefix, "pion-station-git-v1-");
    assert.equal(out.git_seed_prefix, "");
    assert.equal(out.git_key, `pion-station-git-v1-${"3".repeat(64)}`);
    assert.ok(out.key!.endsWith(`-${"1".repeat(64)}`), `${slot} uses SOURCES`);
  }

  // Divergent host net rev: host scope switches toolchain segment to the 40-hex net rev (still valid is_long_hex for cache_prune).
  const divergeDir = mkdtempSync(join(tmpdir(), "pion-cas-diverge-"));
  try {
    const hostNetRev = "b".repeat(40);
    mkdirSync(join(divergeDir, "pion/station"), { recursive: true });
    mkdirSync(join(divergeDir, "pion/station-host"), { recursive: true });
    writeFileSync(join(divergeDir, "pion/station/TOOLCHAIN"), `${"c".repeat(40)}\n`);
    writeFileSync(join(divergeDir, "pion/station-host/pion.lock"), `[[package]]\nname = "net"\nrev = "${hostNetRev}"\nsubdir = "std/net"\n`);
    const hostOut = runKey("station-host", "", divergeDir);
    assert.equal(hostOut.prefix, `pion-cas-v2-station-host-${hostNetRev}-`);
    assert.equal(hostOut.key, `pion-cas-v2-station-host-${hostNetRev}-${"2".repeat(64)}`);
    const stationOut = runKey("main-unit-linux-x64", "", divergeDir);
    assert.equal(stationOut.prefix, `pion-cas-v2-main-unit-linux-x64-${"a".repeat(64)}-`);
  } finally {
    rmSync(divergeDir, { recursive: true, force: true });
  }

  // Parse actual pion/station-host lockfile (rev, subdir) pairs to test git-budget end-to-end.
  const hostLock = readFileSync(join(root, "pion/station-host/pion.lock"), "utf8");
  const hostPairs: [string, string][] = [];
  for (const block of hostLock.split("[[package]]").slice(1)) {
    const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
    const subdir = /^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "";
    if (rev) hostPairs.push([rev, subdir]);
  }
  assert.ok(hostPairs.some(([, sd]) => sd === "std/net"), "host lockfile includes AFK-surf/pion std/net");

  const runGitBudget = (home: string, scope: "host" | "station", cwd: string = root) => {
    const ghOut = join(home, "gh-out");
    writeFileSync(ghOut, "");
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", gitBudgetScript], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        GITHUB_REF: "refs/heads/main",
        GITHUB_OUTPUT: ghOut,
        JOB_END: String(Math.floor(Date.now() / 1000) + 120),
        RESERVE: "20",
        PION_CAS_GIT_SCOPE: scope,
      },
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return { out: readFileSync(ghOut, "utf8").trim(), stdout: res.stdout };
  };

  const fakeHome = mkdtempSync(join(tmpdir(), "pion-cas-git-"));
  try {
    const gitRoot = join(fakeHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const sparse = join(gitRoot, "sparse");
    const repos = join(gitRoot, "repos");
    const reposV2 = join(gitRoot, "repos-v2");
    const trash = join(gitRoot, "trash");
    const pins = join(gitRoot, "pins");
    const pinsFlock = join(gitRoot, "pins.flock");
    const rootTmp = join(gitRoot, "partial.tmp.123");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    writeFileSync(join(repos, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(reposV2, "mirror.git"), { recursive: true });
    writeFileSync(join(reposV2, "mirror.git/HEAD"), "ref: refs/heads/main\n");
    mkdirSync(join(trash, "old-tree"), { recursive: true });
    writeFileSync(join(trash, "old-tree/junk"), "x");
    mkdirSync(pins, { recursive: true });
    writeFileSync(join(pins, "p1"), "1");
    writeFileSync(pinsFlock, "");
    mkdirSync(rootTmp, { recursive: true });

    // Negative proof 1: leave out std/net manifest -> must refuse to save without mutating mirrors/staging.
    for (const [rev, subdir] of hostPairs) {
      if (subdir === "std/net") continue;
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
      writeFileSync(join(checkouts, `${rev}.ro`), "1\n");
    }
    const staleRev = "f".repeat(40);
    mkdirSync(join(checkouts, staleRev), { recursive: true });
    writeFileSync(join(checkouts, `${staleRev}.ro`), "1\n");

    const miss = runGitBudget(fakeHome, "host");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(repos), "refused save must not mutate repos/");
    assert.ok(existsSync(reposV2), "refused save must not mutate repos-v2/");

    // Negative proof 2: sparse/<rev>/std/net/pion.toml exists, but sparse/<rev>.ro lacks `sub:std/net` seal -> refuse.
    const [pionRev] = hostPairs.find(([, sd]) => sd === "std/net")!;
    mkdirSync(join(sparse, pionRev, "std/net"), { recursive: true });
    writeFileSync(join(sparse, pionRev, "std/net/pion.toml"), 'name = "net"\n');
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\n");
    writeFileSync(join(sparse, `${pionRev}.used`), "1\n");
    writeFileSync(join(sparse, `${pionRev}.flock`), "");
    mkdirSync(join(sparse, staleRev), { recursive: true });
    writeFileSync(join(sparse, `${staleRev}.ro`), "sub:packages/old\n");
    writeFileSync(join(sparse, `${staleRev}.used`), "1\n");
    assert.ok(!existsSync(join(checkouts, pionRev, "std/net/pion.toml")), "std/net only in sparse/");
    assert.ok(!existsSync(join(sparse, pionRev, "pion.toml")), "pion rev has no root pion.toml");

    const unsealed = runGitBudget(fakeHome, "host");
    assert.equal(unsealed.out, "ok=false");
    assert.match(unsealed.stdout, /incomplete host checkouts: missing 1 /);
    assert.ok(existsSync(reposV2), "unsealed sparse refusal must not drop repos-v2/");

    // Positive proof: add `sub:std/net` seal to sparse/<rev>.ro -> must save, drop repos/, repos-v2/, trash/, pins/,
    // pins.flock, *.tmp.*, stale checkouts/sparse + markers + .flock, and keep active checkouts/sparse + .ro/.used.
    writeFileSync(join(sparse, `${pionRev}.ro`), "sub:std/http\nsub:std/net\n");
    const hit = runGitBudget(fakeHome, "host");
    assert.equal(hit.out, "ok=true");
    assert.match(hit.stdout, /pion-cas: saving host git /);
    assert.ok(!existsSync(repos), "bare repos/ mirrors dropped before cache save");
    assert.ok(!existsSync(reposV2), "bare repos-v2/ mirrors dropped before cache save");
    assert.ok(!existsSync(trash), "trash/ dropped before cache save");
    assert.ok(!existsSync(pins), "pins/ dropped before cache save");
    assert.ok(!existsSync(pinsFlock), "pins.flock dropped before cache save");
    assert.ok(!existsSync(rootTmp), "root *.tmp.* dropped before cache save");
    assert.ok(!existsSync(join(checkouts, staleRev)), "stale checkout pruned");
    assert.ok(!existsSync(join(checkouts, `${staleRev}.ro`)), "stale .ro marker pruned");
    assert.ok(!existsSync(join(sparse, staleRev)), "stale sparse checkout pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.ro`)), "stale sparse .ro marker pruned");
    assert.ok(!existsSync(join(sparse, `${staleRev}.used`)), "stale sparse .used marker pruned");
    assert.ok(!existsSync(join(sparse, `${pionRev}.flock`)), "ephemeral .flock file pruned");
    assert.ok(existsSync(join(sparse, pionRev, "std/net/pion.toml")), "host sparse pion checkout kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.ro`)), "host sparse .ro marker kept");
    assert.ok(existsSync(join(sparse, `${pionRev}.used`)), "host sparse .used marker kept");
    assert.ok(existsSync(join(checkouts, `${pionRev}.ro`)), "host checkouts .ro marker kept");
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // Negative proof 3: root package (empty subdir) must NEVER be satisfied by sparse/<rev>/pion.toml alone.
  const rootPkgRepo = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-repo-"));
  const rootPkgHome = mkdtempSync(join(tmpdir(), "pion-cas-rootpkg-home-"));
  try {
    const rootRev = "a".repeat(40);
    mkdirSync(join(rootPkgRepo, "pion/station-host"), { recursive: true });
    writeFileSync(
      join(rootPkgRepo, "pion/station-host/pion.lock"),
      `[[package]]\nname = "rootpkg"\nrev = "${rootRev}"\n`,
    );
    const gi = spawnSync("git", ["init", "-q"], { cwd: rootPkgRepo, encoding: "utf8" });
    assert.equal(gi.status, 0, gi.stderr);
    const ga = spawnSync("git", ["add", "pion/station-host/pion.lock"], { cwd: rootPkgRepo, encoding: "utf8" });
    assert.equal(ga.status, 0, ga.stderr);

    const gitRoot = join(rootPkgHome, ".cache/pion/git");
    mkdirSync(join(gitRoot, "sparse", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "sparse", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    writeFileSync(join(gitRoot, "sparse", `${rootRev}.ro`), "sub:\n");
    const sparseRootMiss = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(sparseRootMiss.out, "ok=false");
    assert.match(sparseRootMiss.stdout, /incomplete host checkouts: missing 1 /);

    mkdirSync(join(gitRoot, "checkouts", rootRev), { recursive: true });
    writeFileSync(join(gitRoot, "checkouts", rootRev, "pion.toml"), 'name = "rootpkg"\n');
    const fullRootHit = runGitBudget(rootPkgHome, "host", rootPkgRepo);
    assert.equal(fullRootHit.out, "ok=true");
  } finally {
    rmSync(rootPkgRepo, { recursive: true, force: true });
    rmSync(rootPkgHome, { recursive: true, force: true });
  }

  // Station scope positive/negative proof as well (all 9 station-main revs, including mime).
  const stationLock = readFileSync(join(root, "pion/station-main/pion.lock"), "utf8");
  const stationPairs: [string, string][] = [];
  for (const block of stationLock.split("[[package]]").slice(1)) {
    const rev = /^rev = "([0-9a-f]{40})"$/m.exec(block)?.[1];
    const subdir = /^subdir = "([^"]*)"$/m.exec(block)?.[1] ?? "";
    if (rev) stationPairs.push([rev, subdir]);
  }
  const fakeStationHome = mkdtempSync(join(tmpdir(), "pion-cas-station-git-"));
  try {
    const gitRoot = join(fakeStationHome, ".cache/pion/git");
    const checkouts = join(gitRoot, "checkouts");
    const repos = join(gitRoot, "repos");
    mkdirSync(join(repos, "mirror.git"), { recursive: true });
    for (const [rev, subdir] of stationPairs.slice(1)) {
      const dir = subdir ? join(checkouts, rev, subdir) : join(checkouts, rev);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "pion.toml"), 'name = "pkg"\n');
    }
    const miss = runGitBudget(fakeStationHome, "station");
    assert.equal(miss.out, "ok=false");
    assert.match(miss.stdout, /incomplete station checkouts: missing 1 /);

    const [firstRev, firstSubdir] = stationPairs[0]!;
    const firstDir = firstSubdir ? join(checkouts, firstRev, firstSubdir) : join(checkouts, firstRev);
    mkdirSync(firstDir, { recursive: true });
    writeFileSync(join(firstDir, "pion.toml"), 'name = "pkg"\n');
    const hit = runGitBudget(fakeStationHome, "station");
    assert.equal(hit.out, "ok=true");
    assert.ok(!existsSync(repos), "station scope also drops bare repos/");
  } finally {
    rmSync(fakeStationHome, { recursive: true, force: true });
  }
});

test("station-host-sessions and macOS station-host shards trigger on host_sessions/host_unit paths and block gate on fail/cancel/unexpected skip", () => {
  const runPlan = (path: string, extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${path}\n`,
      env: { ...process.env, ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  // Every host_unit path (including i18n, codecgen, and mb-harness counterexamples) must enable station_host_sessions.
  for (const p of [
    "pion/station-host/host_sessions/src/waiting_timers_test.pion",
    "client/i18n/catalog/zh/station.json",
    "pion/tools/codecgen/pion.toml",
    "station/test/mb-harness.ts",
  ]) {
    assert.match(runPlan(p), /^station_host_sessions=true$/m, `${p} must enable station_host_sessions`);
  }
  // Push to refs/heads/main must always enable station_host_sessions (matching pion-station-main.yml --main host_unit=true).
  for (const p of ["station/native/launcher/src/main.rs", "scripts/check.sh"]) {
    assert.match(
      runPlan(p, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" }),
      /^station_host_sessions=true$/m,
      `main push touching ${p} must enable station_host_sessions`,
    );
  }
  assert.match(
    runPlan("pion/station-host/host_sessions/src/waiting_timers_test.pion"),
    /^station_host_macos=true$/m,
    "host_sessions unit test change must enable station_host_macos",
  );

  const jobBlock = (name: string) => {
    const start = pipeline.indexOf(`\n  ${name}:\n`);
    assert.ok(start >= 0, `pipeline.yml has ${name}`);
    const end = pipeline.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return pipeline.slice(start, end < 0 ? undefined : start + 1 + end);
  };

  const macosJobs = [
    "station-host-macos",
    "station-host-macos-sessions",
    "station-host-macos-build",
  ];
  const allJobs = ["station-host-sessions", ...macosJobs];
  const gateBlock = jobBlock("gate");
  const gateNeeds = /needs: \[([^\]]+)\]/.exec(gateBlock)![1]!.split(",").map((s) => s.trim());
  for (const name of allJobs) {
    assert.ok(gateNeeds.includes(name), `gate.needs must include ${name}`);
  }
  assert.match(jobBlock("station-host-sessions"), /needs\.plan\.outputs\.station_host_sessions == 'true'/);
  assert.match(jobBlock("station-host-sessions"), /pionc test --json --package host_sessions pion\/station-host/);
  for (const name of macosJobs) {
    assert.match(jobBlock(name), /needs\.plan\.outputs\.station_host_macos == 'true'/, `${name} must trigger on station_host_macos`);
  }
  assert.match(jobBlock("station-host-macos"), /pionc test --json --exclude host_sessions pion\/station-host/);
  assert.match(jobBlock("station-host-macos-sessions"), /pionc test --json --package host_sessions pion\/station-host/);

  // Execute gate's actual result-check script against synthetic results to verify fail, cancel, and unexpected skip all exit non-zero.
  const runMatch = /STATION_HOST_SESSIONS_REQUIRED: \$\{\{ needs\.plan\.outputs\.station_host_sessions \}\}\n {8}run: \|\n([\s\S]*?)\n {6}- /.exec(gateBlock);
  assert.ok(runMatch, "gate has STATION_HOST_SESSIONS_REQUIRED check step");
  const gateScript = runMatch[1]!
    .split("\n")
    .map((l) => (l.startsWith("          ") ? l.slice(10) : l))
    .join("\n");

  const runGate = (results: Record<string, { result: string }>, macReq: string, sessReq: string) =>
    spawnSync("bash", ["-euo", "pipefail", "-c", gateScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        RESULTS: JSON.stringify(results),
        STATION_HOST_REQUIRED: macReq,
        STATION_HOST_SESSIONS_REQUIRED: sessReq,
      },
    });

  const allOk = Object.fromEntries(allJobs.map((k) => [k, { result: "success" }]));
  assert.equal(runGate(allOk, "true", "true").status, 0, "all planned station-host shards succeeding must pass gate");
  for (const badResult of ["failure", "cancelled", "skipped"]) {
    const mutated = { ...allOk, "station-host-sessions": { result: badResult } };
    assert.notEqual(
      runGate(mutated, "false", "true").status,
      0,
      `planned station-host-sessions with result=${badResult} must fail gate even when macOS shards are unplanned`,
    );
  }
  const allSkipped = Object.fromEntries(allJobs.map((k) => [k, { result: "skipped" }]));
  assert.equal(runGate(allSkipped, "false", "false").status, 0, "unplanned station-host shards skipped must pass gate");
});

test("plan.sh scopes check_rust_matrix to affected Rust crates and pipeline.yml skips cached desktop-updater-win", () => {
  const runPlan = (paths: string[], extraEnv: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["scripts/plan.sh"], {
      cwd: root,
      encoding: "utf8",
      input: `${paths.join("\n")}\n`,
      env: { ...process.env, range: "x..y", GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push", ...extraEnv },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(
      r.stdout
        .trim()
        .split("\n")
        .map((l) => {
          const i = l.indexOf("=");
          return [l.slice(0, i), l.slice(i + 1)] as [string, string];
        }),
    );
  };
  const cratesOf = (paths: string[], extraEnv: Record<string, string> = {}) => {
    const out = runPlan(paths, extraEnv);
    const parsed = JSON.parse(out.check_rust_matrix!) as { include: { crate: string; dir: string }[] };
    assert.equal(out.check_rust, String(parsed.include.length > 0), `check_rust agrees with matrix for ${paths.join(",")}`);
    return parsed.include.map((e) => e.crate);
  };

  assert.deepEqual(cratesOf(["docs/development.md"]), []);
  assert.deepEqual(cratesOf(["station/native/launcher/AGENTS.md"]), []);
  assert.deepEqual(cratesOf(["station/native/launcher/src/run.rs"]), ["launcher"]);
  assert.deepEqual(cratesOf(["station/native/runner/src/main.rs"]), ["runner"]);
  assert.deepEqual(cratesOf(["station/native/rescue/src/main.rs"]), ["rescue"]);
  assert.deepEqual(cratesOf(["station/native/screen/src/lib.rs"]), ["screen"]);
  assert.deepEqual(cratesOf(["station/native/screen-linux/src/lib.rs"]), ["screen-linux"]);
  assert.deepEqual(cratesOf(["client/pdf-wasm/src/lib.rs"]), ["pdf-wasm"]);
  assert.deepEqual(cratesOf(["client/shell/src/lib.rs"]), ["client"]);
  assert.deepEqual(cratesOf(["client/shell/src/mesh.rs"]), ["mesh", "client"]);
  assert.deepEqual(cratesOf(["client/shell/src/screen_dgram.rs"]), ["mesh", "client"]);
  assert.deepEqual(cratesOf(["libs/mesh-transport/src/lib.rs"]), ["mesh", "mesh-transport", "client"]);
  assert.deepEqual(cratesOf(["vendor/noq-udp/src/lib.rs"]), ["mesh", "client"]);
  const allNine = ["launcher", "runner", "mesh", "rescue", "screen", "screen-linux", "mesh-transport", "client", "pdf-wasm"];
  assert.deepEqual(cratesOf([".github/actions/setup-native-linux/action.yml"]), allNine);
  assert.deepEqual(cratesOf(["docs/development.md"], { range: "all" }), allNine);

  // pipeline.yml wires check_rust_matrix into check-rust and skips desktop-updater-win when plan cached & uploaded it.
  assert.match(pipeline, /check_rust_matrix: \$\{\{ steps\.plan\.outputs\.check_rust_matrix \}\}/);
  assert.match(pipeline, /matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.check_rust_matrix\) \}\}/);
  assert.match(pipeline, /win_updater_cached: \$\{\{ steps\.win-updater-ready\.outputs\.ready \}\}/);
  assert.match(pipeline, /needs\.plan\.outputs\.win_updater_cached != 'true'/);
  // Best-effort restore/upload in plan must never fail plan on transient cache/artifact errors.
  assert.match(pipeline, /- id: win-updater-cache\n[^\n]+\n        continue-on-error: true/);
  assert.match(pipeline, /- id: win-updater-upload\n[^\n]+\n        continue-on-error: true/);
});

test("scripts/check.sh does not duplicate root test/**/*.test.ts steps when pnpm test already ran", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: { test?: string } };
  assert.match(
    pkg.scripts?.test ?? "",
    /node --test\b.*test\/\*\*\/\*\.test\.ts/,
    "root pnpm test must cover test/**/*.test.ts for scripts/check.sh tests_ran deduplication to remain sound",
  );
  const check = readFileSync(join(root, "scripts/check.sh"), "utf8");
  const lines = check.split("\n");
  assert.match(check, /\btests_ran=1\n\s+step "tests" .* pnpm test/);
  let matched = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/\bstep\b.*\bnode --test\b.*\s+test\/[^\s"';]+\.test\.ts(?:[\s;]|$)/.test(line)) continue;
    matched++;
    // Inspect only the inline `if ...; then step ...` or the immediately enclosing `if`/`else`
    // block, stopping at any preceding `fi` so an adjacent guarded block can never mask a missing guard.
    let guarded = /\[\s*\$tests_ran\s*=\s*0\s*\]/.test(line);
    if (!guarded) {
      let sawElse = false;
      for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
        const prev = (lines[j] ?? "").trim();
        if (prev === "fi" || /\bfi$/.test(prev)) break;
        if (prev === "else") {
          sawElse = true;
          continue;
        }
        if (/^if\b/.test(prev)) {
          if (/\[\s*\$tests_ran\s*=\s*0\s*\]/.test(prev) || (sawElse && /^\s*if\s+\[\s*\$tests_ran\s*=\s*1\s*\];\s*then$/.test(prev))) {
            guarded = true;
          }
          break;
        }
      }
    }
    assert.ok(
      guarded,
      `scripts/check.sh:${i + 1} runs a root test/*.test.ts file without guarding on $tests_ran = 0 (duplicates pnpm test): ${line.trim()}`,
    );
  }
  assert.ok(matched >= 13, `expected at least 13 root test/*.test.ts steps in scripts/check.sh, saw ${matched}`);
  // Files outside test/**/*.test.ts (scripts/*.test.ts, *.test.mjs, station/test/*.test.ts) must still run when tests_ran=1.
  assert.match(check, /if \[ \$tests_ran = 1 \]; then\n\s+step "release included-changes manifest test" node --test scripts\/release-included\.test\.ts/);
  assert.match(check, /node --test scripts\/gate-rerun-check\.test\.mjs/);
  assert.match(check, /node --test test\/pion-station-e2e-gate-cleanup\.test\.mjs/);
  assert.match(check, /node --test station\/test\/pion-station-hygiene\.test\.ts/);
});
