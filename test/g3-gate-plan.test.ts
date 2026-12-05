import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  assert.match(base, /if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && contains\(fromJSON\('\["success","skipped"\]'\), needs\.natives\.result\) \}\}/);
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
    // (the hosted readers' steps are one YAML anchor for four jobs, natives-<target> theirs and natives-build's: plan
    // builds a target's Pion parts in one of those jobs a run, never two)
    for (const [slot, n] of [...restores, ...saves]) assert.equal(n, 1, `${file}: slot ${slot} once`);
  }
  // (main alone saves: a branch's entries pushed others out of a full cache and were evicted in minutes themselves)
  const action = readFileSync(join(root, ".github/actions/pion-cas/action.yml"), "utf8");
  assert.match(action, /if \[ "\$GITHUB_REF" != refs\/heads\/main \]; then\n\s+echo "pion-cas: not saving on a branch/);
});
