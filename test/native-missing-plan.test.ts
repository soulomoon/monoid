import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  defaults, inputsByGit, inputsIn, inputsOf, key, missingWanted, pair, partNames, pathspec, PION_GIT_EXTRAHEADER_KEY,
  pionGitAuthEnv, rustEnv, targetsOf, tree,
} from "../scripts/native.ts";

// What plan's natives step (pipeline.yml) leans on: native.ts reads the checkout's keys off one git listing as git
// would per part, and one `missing` answers every list plan splits.

const root = fileURLToPath(new URL("..", import.meta.url));

test("every part's key off one listing of the checkout is git's own, file by file", () => {
  const listed = tree(root);
  const byGit = new Map<string, [string, string][]>();
  const git = (paths: string[]) => byGit.get(JSON.stringify(paths)) ?? byGit.set(JSON.stringify(paths), inputsByGit(paths)).get(JSON.stringify(paths))!;
  let parts = 0;
  for (const part of partNames()) for (const target of targetsOf(part)) {
    const ours = key(part, target as never, (paths) => {
      const off = inputsIn(listed, paths);
      assert.ok(off, `${part}:${target}: a pathspec the listing does not answer (${paths.join(" ")})`);
      assert.deepEqual(off, git(paths), `${part}:${target}`);
      return off;
    });
    assert.equal(ours, key(part, target as never, git), `${part}:${target}`);
    parts++;
  }
  assert.ok(parts > 40, `${parts} parts and targets`);
});

test("one part's key asks git of its own paths alone, and is the one off a listing of the checkout", (t) => {
  const listed = tree(root);
  const dir = mkdtempSync(join(tmpdir(), "native-one-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls"), git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s ' "$@" >> "${calls}"; echo >> "${calls}"\nexec "${git}" "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  for (const [part, target] of [["shell-apple", "ios-arm64"], ["pion-reader", "darwin-arm64"]] as const) {
    const ours = key(part, target);
    assert.equal(ours, key(part, target, inputsByGit), `${part}:${target}`);
    assert.equal(ours, key(part, target, (paths) => inputsIn(listed, paths)!), `${part}:${target}`);
    rmSync(calls, { force: true });
    const run = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "key", part, target],
      { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), ours, `${part}:${target}`);
    const lists = readFileSync(calls, "utf8").split("\n").filter((c) => c.startsWith("ls-files "));
    assert.ok(lists.length >= 2, lists.join("\n"));
    for (const c of lists) assert.match(c, / -- \S/, c);
  }
});

test("a listing with changed, new, deleted, staged and ignored files is what git lists of each pathspec", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-inputs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // (a git hook running this, pre-push's check, hands it GIT_DIR and the like: kept, they took this repository's
  // commands, native.ts's listings too, to the checkout's own: a commit on its branch, the user in its shared config)
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const put = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  g("init", "-q");
  g("config", "user.email", "t@example.com"); g("config", "user.name", "t"); g("config", "commit.gpgsign", "false");
  for (const f of ["a.txt", "src/lib.mbt", "src/lib_test.mbt", "src/sub/x_wbtest.mbt", "src/sub/pkg.generated.mbti",
    "src/sub/keep.rs", "src/tests/t.rs", "src/examples/e.rs", "src2/other.txt", "tool/run.mjs", "tool/run.test.mjs",
    "tool/deep/run.test.mjs", "gone.txt", "src/gone.mbt", ".gitignore"]) put(f, f === ".gitignore" ? "*.log\nbuild/\n" : `${f}\n`);
  g("add", "-A"); g("commit", "-qm", "one");
  put("src/lib.mbt", "changed\n");
  put("src/new.mbt", "new\n");
  put("src/new_test.mbt", "new test\n");
  put("src/sub/deeper/fresh.rs", "fresh\n");
  put("src/debug.log", "ignored\n");
  put("src/build/out.o", "ignored\n");
  put("src2/staged.txt", "staged\n"); g("add", "src2/staged.txt");
  put("src2/staged.txt", "staged, then changed\n");
  rmSync(join(dir, "gone.txt")); rmSync(join(dir, "src/gone.mbt"));
  const listed = tree(dir);
  const specs = [
    ["src"], ["src2"], ["a.txt", "gone.txt"], ["src", "src2", "tool", "a.txt"], ["nothing/here"], ["src/sub"],
    ["src", ":(exclude,glob)**/*_test.mbt", ":(exclude,glob)**/*_wbtest.mbt", ":(exclude,glob)**/pkg.generated.mbti"],
    ["src", ":(exclude,glob)src/**/*.rs"], ["tool", ":(exclude,glob)tool/*test.mjs"], ["src/lib.mbt"], ["sr"],
  ];
  for (const paths of specs) assert.deepEqual(inputsIn(listed, paths), inputsByGit(paths, dir), paths.join(" "));
  // (what it does not answer as git does goes to git)
  for (const paths of [["."], ["src/"], ["src/*.mbt"], [":(glob)src"], [":!src"], ["./src"], [""], [":(exclude,glob)src/[ab].mbt", "src"],
    [":(exclude,glob)**/*_test.mbt"]]) assert.equal(pathspec(paths), null, paths.join(" "));
});

const BRANCH = Object.fromEntries([...readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8")
  .matchAll(/^ {2}(BRANCH_[A-Z_]+): (.+)$/gm)].map((m) => [m[1]!, m[2]!.trim().split(/\s+/)]));

test("plan splits one missing by what its lists name, as each list asked alone did", () => {
  // Apple's are the darwin-* and ios-* targets, which plan's step tells apart by name; shell-station:linux-x64,
  // which it asks after on main, is one of --linux's.
  const mac = defaults(false, true, false), linux = defaults(false, false, true);
  assert.ok(mac.length > 0 && mac.every(([, t]) => /^(darwin|ios)-/.test(t)), JSON.stringify(mac));
  assert.ok(linux.length > 0 && linux.every(([, t]) => !/^(darwin|ios)-/.test(t)), JSON.stringify(linux));
  assert.ok(linux.some(([p, t]) => p === "shell-station" && t === "linux-x64"));
  assert.ok(mac.some(([p, t]) => p === "shell-apple-station" && t === "darwin-arm64"));
  assert.ok(mac.some(([p, t]) => p === "station-pion" && t === "darwin-arm64"));
  for (const t of ["linux-x64", "linux-arm64", "win32-x64"]) {
    assert.ok(linux.some(([p, target]) => p === "station-pion" && target === t), `missing station-pion:${t} in --linux defaults`);
  }
  assert.deepEqual(missingWanted(["--linux", "--mac"]).map(String).sort(), [...mac, ...linux].map(String).sort());
  // The BRANCH_ lists say each part:target as missing answers it.
  assert.deepEqual(Object.keys(BRANCH).sort(), [
    "BRANCH_HARNESS",
    "BRANCH_MAC_NATIVES",
    "BRANCH_MAC_READER",
    "BRANCH_MAC_SHELL_STATION",
    "BRANCH_MAC_STATION_PION",
    "BRANCH_NATIVES",
    "BRANCH_WIN_NATIVES",
    "BRANCH_WIN_READER",
  ]);
  assert.ok(!BRANCH.BRANCH_NATIVES!.some((a) => /:(android-arm64|win32-x64)$/.test(a)), "BRANCH_NATIVES excludes android-arm64 and win32-x64");
  assert.deepEqual(BRANCH.BRANCH_MAC_READER, ["pion-reader:darwin-arm64", "cli:darwin-arm64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_SHELL_STATION, ["shell-apple-station:darwin-arm64"]);
  assert.deepEqual(BRANCH.BRANCH_MAC_STATION_PION, ["station-pion:darwin-arm64"]);
  for (const list of Object.values(BRANCH)) for (const a of list) assert.equal(pair(a.split(":")).join(":"), a);
  // One flag alone, parts alone, or neither: what missing took before.
  for (const [w, m, l] of [[true, false, false], [false, true, false], [false, false, true]] as const) {
    assert.deepEqual(missingWanted([w ? "--windows" : m ? "--mac" : "--linux"]), defaults(w, m, l));
  }
  assert.deepEqual(missingWanted([]), defaults(false, false, false));
  assert.deepEqual(missingWanted(BRANCH.BRANCH_NATIVES!), BRANCH.BRANCH_NATIVES!.map((a) => pair(a.split(":"))));
  assert.deepEqual(missingWanted(["pion-reader:linux-x64", "--linux", "pion-reader:linux-x64"]).filter(([p, t]) => p === "pion-reader" && t === "linux-x64").length, 1);
});

test("one missing for every list plan asks checks R2 first, uses GraphQL for misses, and falls back to REST", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-missing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = join(dir, "requests"), preload = join(dir, "preload.mjs");
  // Parts absent from R2; `mesh-darwin-arm64-` is also present only in the release when NATIVE_TEST_IN_RELEASE=1.
  const lacking = [
    "mesh-darwin-arm64-",
    "pion-reader-linux-x64-",
    "shell-station-linux-x64-",
    "shell-apple-station-darwin-arm64-",
    "station-pion-darwin-arm64-",
    "station-pion-linux-x64-",
    "station-pion-win32-x64-",
  ];
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    const lacking = ${JSON.stringify(lacking)};
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      const name = url.pathname.split('/').at(-1);
      appendFileSync(${JSON.stringify(requests)}, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'app.still.fail') return new Response(lacking.some((l) => name.startsWith(l)) ? '' : 'a', { status: lacking.some((l) => name.startsWith(l)) ? 404 : 206 });
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        if (process.env.NATIVE_TEST_GQL_FAIL === '1') return new Response('', { status: 502 });
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          const inRel = process.env.NATIVE_TEST_IN_RELEASE === '1' && String(v).startsWith('mesh-darwin-arm64-');
          release['a' + idx] = { nodes: inRel ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      if (url.hostname === 'api.github.com' && url.pathname.endsWith('/releases/tags/native-artifacts')) return Response.json({ assets: [] });
      throw new Error('unexpected request ' + at);
    };
  `);
  const runMissing = (extraEnv: Record<string, string>, ...args: string[]) => {
    rmSync(requests, { force: true });
    const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "missing", ...args], {
      cwd: root, encoding: "utf8", env: { ...process.env, STILLFAIL_NATIVE_RETRY_MS: "0", STILLFAIL_DIRECT_DNS: "",
        STILLFAIL_NATIVE_STORE: "https://app.still.fail/releases/natives", STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
        STILLFAIL_NATIVE_RELEASE: "native-artifacts", STILLFAIL_NATIVE_GITHUB: "https://github.com",
        STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com", GH_TOKEN: "native-test-token", GITHUB_TOKEN: "", ...extraEnv },
    });
    assert.equal(run.status, 0, run.stderr);
    const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
    return { out: run.stdout.split("\n").filter(Boolean), asked };
  };
  // When every wanted part is already in R2, zero GitHub API calls are made.
  const allHit = runMissing({}, "mesh:linux-x64", "pion-reader:darwin-arm64");
  assert.deepEqual(allHit.out, []);
  assert.equal(allHit.asked.filter((r) => r.startsWith("api.github.com ")).length, 0, allHit.asked.join("\n"));

  // When parts are absent from R2, one GraphQL query checks only the lacking names (0 REST calls).
  const gqlHit = runMissing({ NATIVE_TEST_IN_RELEASE: "1" }, "--mac");
  assert.deepEqual(gqlHit.out, ["station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(gqlHit.asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);

  const missing = (...args: string[]) => {
    const { out, asked } = runMissing({}, ...args);
    assert.deepEqual(asked.filter((r) => r.startsWith("api.github.com ")), ["api.github.com /graphql"]);
    return out;
  };
  // main's: --linux and --mac at once, Apple's first
  assert.deepEqual(missing("--linux", "--mac"), [
    "mesh:darwin-arm64",
    "station-pion:darwin-arm64",
    "shell-apple-station:darwin-arm64",
    "pion-reader:linux-x64",
    "station-pion:linux-x64",
    "station-pion:win32-x64",
    "shell-station:linux-x64",
  ]);
  assert.deepEqual(missing("--mac"), ["mesh:darwin-arm64", "station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(missing("--linux"), ["pion-reader:linux-x64", "station-pion:linux-x64", "station-pion:win32-x64", "shell-station:linux-x64"]);
  // GraphQL failure cleanly falls back to REST release listing once.
  const restFallback = runMissing({ NATIVE_TEST_GQL_FAIL: "1" }, "--mac");
  assert.deepEqual(restFallback.out, ["mesh:darwin-arm64", "station-pion:darwin-arm64", "shell-apple-station:darwin-arm64"]);
  assert.deepEqual(restFallback.asked.filter((r) => r.startsWith("api.github.com ")), [
    "api.github.com /graphql",
    "api.github.com /repos/AFK-surf/monoid/releases/tags/native-artifacts",
  ]);
  // a branch's: every list and the runners' shell-station/station-pion, each once
  const want = [
    ...BRANCH.BRANCH_NATIVES!,
    ...BRANCH.BRANCH_WIN_READER!,
    ...BRANCH.BRANCH_HARNESS!,
    ...BRANCH.BRANCH_MAC_NATIVES!,
    ...BRANCH.BRANCH_MAC_READER!,
    ...BRANCH.BRANCH_MAC_SHELL_STATION!,
    ...BRANCH.BRANCH_MAC_STATION_PION!,
    "station-pion:linux-x64",
    "station-pion:linux-arm64",
    "shell-station:linux-x64",
    "shell-station:win32-x64",
    "pion-reader:linux-x64",
  ];
  assert.deepEqual(missing(...want), [
    "shell-station:linux-x64",
    "pion-reader:linux-x64",
    "station-pion:win32-x64",
    "mesh:darwin-arm64",
    "shell-apple-station:darwin-arm64",
    "station-pion:darwin-arm64",
    "station-pion:linux-x64",
  ]);
});

test("plan.sh triggers station on pion-reader and station-pion production inputs and ignores tests and docs", { skip: process.platform === "win32" }, () => {
  const cases: [string, boolean][] = [
    ["pion/station/TOOLCHAIN", true],
    ["pion/station/pion.toml", true],
    ["pion/station/pion.lock", true],
    ["pion/station/scripts/build.sh", true],
    ["pion/station/scripts/ensure-pionc.sh", true],
    ["pion/station/packages/smoke/src/main.pion", true],
    ["pion/station/packages/readops_core/src/selftest.pion", true],
    ["pion/base/packages/base_codec/src/lib.pion", true],
    ["pion/station-main/pion.toml", true],
    ["pion/station-main/packages/station_cli/src/cli.pion", true],
    ["pion/station-host/pion.lock", true],
    ["pion/station-host/scripts/build.sh", true],
    ["pion/station-host/host_main/src/main.pion", true],
    ["pion/station-host/host_native/native/net.h", true],
    ["pion/rules/packages/lock/src/lock.pion", true],
    ["pion/sched/packages/sched_core/src/decide.pion", true],
    ["client/i18n/catalog/zh/station.json", true],
    ["client/i18n/brand.ts", true],
    ["pion/station/packages/readops_chats/src/readops_chats_test.pion", false],
    ["pion/station/packages/host_shim/native/host_shim_test.c", false],
    ["pion/base/packages/base_codec/src/lib_test.pion", false],
    ["pion/station/AGENTS.md", false],
    ["pion/station/README.md", false],
    ["pion/station-main/packages/station_cli/src/station_cli_test.pion", false],
    ["pion/station-main/packages/station_sys/native/station_sys_test.c", false],
    ["pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs", false],
    ["pion/station-main/AGENTS.md", false],
    ["pion/station-main/CLAUDE.md", false],
    ["pion/station-main/README.md", false],
    ["pion/station-host/AGENTS.md", false],
    ["pion/station-host/tests/e2e/comma-worker.test.ts", false],
    ["pion/station-host/host_upkeep/tests/integration.mjs", false],
    ["pion/station-host/host_mesh/integration/src/main.pion", false],
    ["pion/rules/packages/lock/src/lock_test.pion", false],
    ["pion/rules/packages/AGENTS.md", false],
    ["pion/rules/packages/README.md", false],
    ["pion/sched/packages/sched_core/sched_test.pion", false],
    ["pion/sched/packages/sched_cli/src/main.pion", false],
  ];
  const script = `PLAN_SOURCE=1; . scripts/plan.sh; range=
while IFS= read -r changed; do decide; echo "$changed $station"; done`;
  const out = execFileSync("bash", ["-c", script], {
    cwd: root,
    input: cases.map(([p]) => p).join("\n") + "\n",
    encoding: "utf8",
  }).trim().split("\n");
  for (const [i, [path, expected]] of cases.entries()) {
    assert.equal(out[i], `${path} ${expected}`, path);
  }
  const stationPionFiles = inputsIn(tree(root), inputsOf("station-pion"));
  assert.ok(stationPionFiles, "expected station-pion inputs from git tree");
  assert.equal(
    stationPionFiles.some(([f]) => f === "pion/station-main/packages/station_replica/scripts/sfb1-interop.mjs"),
    false,
    "sfb1-interop.mjs test script must be excluded from station-pion inputs",
  );
});

test("native.ts status uses GraphQL publishedNames with zero REST calls when GH_TOKEN is set", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-status-gql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = join(dir, "requests"), preload = join(dir, "preload.mjs");
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      appendFileSync(${JSON.stringify(requests)}, url.hostname + ' ' + url.pathname + '\\n');
      if (url.hostname === 'api.github.com' && url.pathname === '/graphql') {
        const { variables } = JSON.parse(String(init.body || '{}'));
        const release = {};
        for (const [k, v] of Object.entries(variables || {})) {
          if (!/^n\\d+$/.test(k)) continue;
          const idx = k.slice(1);
          release['a' + idx] = { nodes: String(v).startsWith('mesh-linux-x64-') ? [{ name: v }] : [] };
        }
        return Response.json({ data: { repository: { release } } });
      }
      throw new Error('unexpected REST request ' + at);
    };
  `);
  const run = spawnSync(process.execPath, ["--import", preload, join(root, "scripts/native.ts"), "status"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      STILLFAIL_NATIVE_RETRY_MS: "0",
      STILLFAIL_DIRECT_DNS: "",
      STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
      STILLFAIL_NATIVE_RELEASE: "native-artifacts",
      STILLFAIL_NATIVE_GITHUB_API: "https://api.github.com",
      GH_TOKEN: "native-test-token",
      GITHUB_TOKEN: "",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const asked = readFileSync(requests, "utf8").split("\n").filter(Boolean);
  assert.ok(asked.length >= 1, "expected at least one GraphQL batch");
  assert.ok(asked.every((r) => r === "api.github.com /graphql"), asked.join("\n"));
  assert.match(run.stdout, /^mesh\s+linux-x64\s+\S+\s+\S+\s+published$/m);
});

const mergeSha = "1234567890abcdef1234567890abcdef12345678";

const ignoredRuns = [
  { id: 551, event: "pull_request", status: "completed", conclusion: "skipped" },
  { id: 552, event: "merge_group", status: "completed", conclusion: "success" },
  { id: 553, event: "pull_request", status: "completed", conclusion: "cancelled" },
  { id: 554, event: "workflow_dispatch", status: "in_progress", conclusion: null },
];
const prRuns = (id: number) => JSON.stringify({
  workflow_runs: [...ignoredRuns, { id, event: "pull_request", status: "in_progress", conclusion: null }],
});

test("a skipped draft, cancelled PR or queue run cannot stand in for a ready PR", { skip: process.platform === "win32" }, () => {
  const result = execFileSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { jq -r "$2"; }
    pipeline_run '.id // empty'
  `], { cwd: root, env: { ...process.env, GITHUB_REF: "refs/pull/42/merge" }, input: JSON.stringify({ workflow_runs: ignoredRuns }), encoding: "utf8" });
  assert.equal(result, "");
});

test("pipeline_run filters by event=merge_group under GITHUB_EVENT_NAME=merge_group and ignores cancelled/skipped runs", { skip: process.platform === "win32" }, () => {
  const mgRuns = JSON.stringify({
    workflow_runs: [
      { id: 601, event: "merge_group", status: "completed", conclusion: "cancelled" },
      { id: 602, event: "merge_group", status: "completed", conclusion: "skipped" },
      { id: 603, event: "merge_group", status: "in_progress", conclusion: null },
    ],
  });
  const got = execFileSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-42-abc", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: mgRuns,
    encoding: "utf8",
  });
  assert.equal(got.trim(), "603");

  // Negative: when all merge_group runs are cancelled or skipped, returns empty and queries event=merge_group.
  const onlyIgnored = JSON.stringify({
    workflow_runs: [
      { id: 604, event: "merge_group", status: "completed", conclusion: "cancelled" },
      { id: 605, event: "merge_group", status: "completed", conclusion: "skipped" },
    ],
  });
  const neg = spawnSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-42-abc", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: onlyIgnored,
    encoding: "utf8",
  });
  assert.equal(neg.status, 0, neg.stderr);
  assert.equal(neg.stdout.trim(), "");
  assert.match(neg.stderr, /event=merge_group/);

  // Regression: when GITHUB_EVENT_NAME=merge_group leaks from a merge-queue runner alongside a PR ref,
  // pipeline_run must take the PR branch (no event=merge_group query, and merge_group runs ignored).
  const prUnderMgEnv = spawnSync("bash", ["-ec", `
    source scripts/wait-shell.sh
    api() { echo "$1" >&2; jq -r "$2"; }
    pipeline_run '.id // empty'
  `], {
    cwd: root,
    env: { ...process.env, GITHUB_REF: "refs/pull/42/merge", GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: "a".repeat(40) },
    input: JSON.stringify({ workflow_runs: ignoredRuns }),
    encoding: "utf8",
  });
  assert.equal(prUnderMgEnv.status, 0, prUnderMgEnv.stderr);
  assert.equal(prUnderMgEnv.stdout.trim(), "");
  assert.doesNotMatch(prUnderMgEnv.stderr, /event=merge_group/);
});

test("only a successful shell job retries an empty artifact index, twice at most and within the deadline", { skip: process.platform === "win32" }, () => {
  for (const [state, budget, tries] of [
    ["completed success", 60, 3], ["completed success", 2, 1], ["completed success", 0, 0],
    ["completed failure", 60, 1], ["completed skipped", 60, 1], ["completed cancelled", 60, 1],
  ] as const) {
    const res = spawnSync("bash", ["-ec", `
      source scripts/wait-shell.sh
      date() { echo 1000; }
      sleep() { :; }
      api() { echo probe >&2; if [ "$attempt" -eq 3 ]; then echo "natives-linux-x64-shell-${mergeSha}"; fi; }
      shell_artifact 555 linux-x64 "${state}" ${1000 + budget}
    `], { cwd: root, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, "probe\n".repeat(tries), state);
    assert.equal(res.stdout.trim(), tries === 3 ? `natives-linux-x64-shell-${mergeSha}` : "", state);
  }
});

test("acquire-shell-station.sh skips /artifacts while queued and restores once in_progress", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-shell-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), inbox = join(dir, "runner-temp"), calls = join(dir, "calls.log"), tickFile = join(dir, "tick"), githubEnv = join(dir, "github-env");
  mkdirSync(bin, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  writeFileSync(tickFile, "0");
  writeFileSync(githubEnv, "");
  const realNode = process.execPath;
  const assetName = `shell-station-linux-x64-${key("shell-station", "linux-x64")}.tar.gz`;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "${key("shell-station", "linux-x64")}"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "shell-station:linux-x64"
  exit 0
fi
if [ "$1" = "scripts/native-handoff.mjs" ] && [ "$2" = "get" ]; then
  echo "handoff:$*" >> "${calls}"
  touch "$3/${assetName}"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(999999)}' ;;
    *actions/runs/999999/jobs*)
      n=$(cat "${tickFile}")
      n=$((n + 1))
      echo "$n" > "${tickFile}"
      if [ "$n" -eq 1 ]; then echo "queued "; else echo "in_progress "; fi
      ;;
    *actions/runs/999999/artifacts*)
      echo "natives-linux-x64-shell-deadbeef"
      echo "natives-linux-x64-${mergeSha}"
      echo "natives-linux-x64-shell-${mergeSha}"
      ;;
  esac
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("bash", [join(root, "scripts/acquire-shell-station.sh"), "linux-x64", "10"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      RUNNER_TEMP: inbox,
      GITHUB_ENV: githubEnv,
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_REF: "refs/pull/42/merge",
      GITHUB_SHA: "deadbeef",
      PIPELINE_HEAD_SHA: "prhead111",
      GH_TOKEN: "test-token",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(readFileSync(githubEnv, "utf8").trim(), `STILLFAIL_NATIVE_INBOX=${inbox}/natives`);
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  assert.ok(log.some((line) => line.includes("head_sha=prhead111&per_page=10")));
  assert.ok(log.some((line) => line.includes(`-n natives-linux-x64-shell-${mergeSha} `)));
  assert.ok(log.includes(`handoff:scripts/native-handoff.mjs get ${inbox}/natives ${mergeSha} --targets linux-x64`));
  // First tick was queued -> /artifacts must NOT be polled until tick 2 (in_progress).
  assert.equal(log.filter((l) => l.includes("/jobs")).length, 2, log.join("\n"));
  assert.equal(log.filter((l) => l.includes("/artifacts")).length, 1, log.join("\n"));
});

test("wait-shell.sh fails fast on main/PR when pipeline is queued or any watched target failed, and hands off cleanly when all remaining builders are in_progress", { skip: process.platform === "win32" }, async (t) => {
  const realNode = process.execPath;
  const realDate = execFileSync("which", ["date"], { encoding: "utf8" }).trim();
  const realSleep = execFileSync("which", ["sleep"], { encoding: "utf8" }).trim();
  const bashSq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const runWait = (opts: {
    ref: string;
    specs: string[];
    missingTicks: string[][];
    pipeRun: string;
    pipeJobs: string;
    mnRun?: string;
    mnJobs?: string;
    branchPipeRun?: string;
    branchPipeJobs?: string;
    branchMnRun?: string;
    branchMnJobs?: string;
    pipeArts?: string;
    /** Epoch returned before each sleep tick (advances only when wait-shell calls sleep). */
    sleepEpochs?: number[];
    jobEnd?: number;
  }) => {
    const dir = mkdtempSync(join(tmpdir(), "wait-shell-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"), calls = join(dir, "calls.log"), tickFile = join(dir, "missing-tick"), stepFile = join(dir, "clock-step");
    mkdirSync(bin, { recursive: true });
    writeFileSync(calls, "");
    writeFileSync(tickFile, "0");
    writeFileSync(stepFile, "0");
    const epochs = opts.sleepEpochs ?? [1000, 1015];
    const ticksBash = opts.missingTicks.map((arr) => bashSq(arr.join("\n"))).join(" ");
    writeFileSync(join(bin, "date"), `#!/usr/bin/env bash
if [ "$1" = "+%s" ]; then
  epochs=(${epochs.join(" ")})
  n=$(cat "${stepFile}")
  if [ "$n" -ge "\${#epochs[@]}" ]; then n=$((\${#epochs[@]} - 1)); fi
  printf '%s\\n' "\${epochs[$n]}"
  exit 0
fi
exec "${realDate}" "$@"
`);
    writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash
if [ "$1" = "3" ]; then
  n=$(cat "${stepFile}")
  echo $((n + 1)) > "${stepFile}"
  exit 0
fi
exec "${realSleep}" "$@"
`);
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  ticks=(${ticksBash})
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  if [ "$n" -ge "\${#ticks[@]}" ]; then n=$((\${#ticks[@]} - 1)); fi
  if [ -n "\${ticks[$n]}" ]; then printf '%s\\n' "\${ticks[$n]}"; fi
  exit 0
fi
exec "${realNode}" "$@"
`);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*branch=main*) printf '%s\\n' '${opts.branchPipeRun ?? opts.pipeRun}' ;;
    *pipeline.yml/runs*) printf '%s\\n' '${opts.pipeRun}' ;;
    *main-natives-linux.yml/runs*branch=main*) printf '%s\\n' '${opts.branchMnRun ?? opts.mnRun ?? ""}' ;;
    *main-natives-linux.yml/runs*) printf '%s\\n' '${opts.mnRun ?? ""}' ;;
    *actions/runs/100/jobs*) printf '%s\\n' '${opts.pipeJobs}' ;;
    *actions/runs/200/jobs*) printf '%s\\n' '${opts.mnJobs ?? "{}"}' ;;
    *actions/runs/300/jobs*) printf '%s\\n' '${opts.branchMnJobs ?? "{}"}' ;;
    *actions/runs/301/jobs*) printf '%s\\n' '${opts.branchPipeJobs ?? "{}"}' ;;
    *actions/runs/100/artifacts*) printf '%s\\n' '${opts.pipeArts ?? '{"artifacts":[]}'}' ;;
  esac
  exit 0
fi
exit 1
`);
    chmodSync(join(bin, "date"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    chmodSync(join(bin, "node"), 0o755);
    chmodSync(join(bin, "gh"), 0o755);
    return new Promise<{ res: { status: number | null; stdout: string; stderr: string }; log: string[] }>((resolve) => {
      execFile("bash", [join(root, "scripts/wait-shell.sh"), ...opts.specs], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          JOB_END: String(opts.jobEnd ?? 1025),
          GITHUB_REPOSITORY: "AFK-surf/monoid",
          GITHUB_REF: opts.ref,
          GITHUB_SHA: "deadbeef",
          PIPELINE_HEAD_SHA: "deadbeef",
          GH_TOKEN: "test-token",
          WAIT_SHELL_POLL_SLEEP: "3",
          WAIT_SHELL_NO_RUN_GRACE: "0",
          WAIT_SHELL_RESERVE: "16",
        },
      }, (err, stdout, stderr) => {
        const status = err ? (typeof err.code === "number" ? err.code : null) : 0;
        const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
        resolve({ res: { status, stdout, stderr }, log });
      });
    });
  };
  const runCases = async (cases: (() => Promise<void>)[]) => {
    let next = 0;
    const workers = Array.from({ length: Math.min(4, cases.length) }, async () => {
      while (next < cases.length) {
        const fn = cases[next++];
        if (fn) await fn();
      }
    });
    await Promise.all(workers);
  };

  await runCases([
    // 1. Main with pipeline queued (no jobs started) and no main-natives-linux active -> fail fast (exit 1).
    async () => {
      const queuedMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 queued ",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        sleepEpochs: [1000, 1015],
      });
      assert.equal(queuedMain.res.status, 1, queuedMain.res.stdout + queuedMain.res.stderr);
      assert.match(queuedMain.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
      assert.ok(queuedMain.log.some((l) => l.includes("pipeline.yml/runs?head_sha=deadbeef&event=push&per_page=10")), queuedMain.log.join("\n"));
    },
    // 2. Main with pipeline queued, but main-natives-linux publish job in_progress -> clean handoff (exit 0).
    async () => {
      const activeMn = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 queued ",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(activeMn.res.status, 0, activeMn.res.stdout + activeMn.res.stderr);
      assert.match(activeMn.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 3. Main with pipeline superseded/cancelled while main-natives-linux publishes on tick 2 -> exits 0.
    async () => {
      const publishedByMn = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-x64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-x64", "mesh:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(publishedByMn.res.status, 0, publishedByMn.res.stdout + publishedByMn.res.stderr);
      assert.match(publishedByMn.res.stdout, /published after/);
    },
    // 4. Main with pipeline cancelled, mesh:linux-x64 failed & still missing, and ONLY arm64 shell in_progress -> fail fast (exit 1).
    async () => {
      const partialFailMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-arm64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-arm64", "mesh:linux-x64"], ["mesh:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"completed","conclusion":"failure"}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(partialFailMain.res.status, 1, partialFailMain.res.stdout + partialFailMain.res.stderr);
      assert.match(partialFailMain.res.stdout, /mesh:linux-x64/);
    },
    // 5. Main with pipeline cancelled, mesh job failed BUT re-check confirms mesh is already published,
    // while remaining arm64 shell is in_progress in main-natives-linux -> clean handoff (exit 0).
    async () => {
      const deadAlreadyPublishedMain = await runWait({
        ref: "refs/heads/main",
        specs: ["shell-station:linux-arm64", "mesh:linux-x64"],
        missingTicks: [["shell-station:linux-arm64", "mesh:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · mesh)","status":"completed","conclusion":"failure"}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(deadAlreadyPublishedMain.res.status, 0, deadAlreadyPublishedMain.res.stdout + deadAlreadyPublishedMain.res.stderr);
      assert.match(deadAlreadyPublishedMain.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 6. PR branch with queued natives-build skips /artifacts and fails fast at deadline.
    async () => {
      const queuedPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"queued","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(queuedPr.res.status, 1, queuedPr.res.stdout + queuedPr.res.stderr);
      assert.equal(queuedPr.log.filter((l) => l.includes("/artifacts")).length, 0, queuedPr.log.join("\n"));
    },
    // 7. PR branch where x64 failed and arm64 succeeded (mixed) -> fail fast consistently (exit 1).
    async () => {
      const mixedFailedPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"completed","conclusion":"success"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(mixedFailedPr.res.status, 1, mixedFailedPr.res.stdout + mixedFailedPr.res.stderr);
      assert.match(mixedFailedPr.res.stdout, /shell-station:linux-x64/);
    },
    // 8. PR branch where x64 failed and arm64 is still in_progress -> fail fast consistently (exit 1).
    async () => {
      const mixedRunningPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(mixedRunningPr.res.status, 1, mixedRunningPr.res.stdout + mixedRunningPr.res.stderr);
      assert.match(mixedRunningPr.res.stdout, /shell-station:linux-x64/);
    },
    // 9. Main where dedicated mesh slot failed while generic natives-build (linux-x64) succeeded -> dedicated slot wins (exit 1).
    async () => {
      const dedicatedSlotWins = await runWait({
        ref: "refs/heads/main",
        specs: ["mesh:linux-x64"],
        missingTicks: [["mesh:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · mesh)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-x64)","status":"completed","conclusion":"success"}]}',
        mnRun: "200 completed success",
        mnJobs: '{"jobs":[]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(dedicatedSlotWins.res.status, 1, dedicatedSlotWins.res.stdout + dedicatedSlotWins.res.stderr);
      assert.match(dedicatedSlotWins.res.stdout, /mesh:linux-x64/);
    },
    // 10. Main where mesh was queued and arm64 in_progress on tick 1, then final check at deadline confirms
    // mesh published and only arm64 remains missing -> recomputes against remaining [arm64] and hands off (exit 0).
    async () => {
      const latePartialPublish = await runWait({
        ref: "refs/heads/main",
        specs: ["mesh:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["mesh:linux-x64", "shell-station:linux-arm64"], ["shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · mesh)","status":"queued","conclusion":null},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        mnRun: "200 completed success",
        mnJobs: '{"jobs":[]}',
        sleepEpochs: [1000, 1010],
      });
      assert.equal(latePartialPublish.res.status, 0, latePartialPublish.res.stdout + latePartialPublish.res.stderr);
      assert.match(latePartialPublish.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 11. PR branch where main publishes the same content key while waiting, causing PR pipeline
    // to skip natives (`completed skipped`) -> re-check confirms published and exits 0.
    async () => {
      const prPublishedWhileWaiting = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"], []],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(prPublishedWhileWaiting.res.status, 0, prPublishedWhileWaiting.res.stdout + prPublishedWhileWaiting.res.stderr);
      assert.match(prPublishedWhileWaiting.res.stdout, /settled after/);
    },
    // 12. PR branch where pipeline skips natives AND the target is still missing -> fails fast (exit 1).
    async () => {
      const prSkippedStillMissing = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64"],
        missingTicks: [["shell-station:linux-x64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
        sleepEpochs: [1000, 1001],
      });
      assert.equal(prSkippedStillMissing.res.status, 1, prSkippedStillMissing.res.stdout + prSkippedStillMissing.res.stderr);
      assert.match(prSkippedStillMissing.res.stdout, /shell-station:linux-x64/);
    },
    // 13. Main with pipeline cancelled, same-SHA main-natives-linux active for other (launcher+runner) & rescue -> publishes on tick 2 (exit 0).
    async () => {
      const otherRescuePublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"],
        missingTicks: [["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · rescue)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(otherRescuePublished.res.status, 0, otherRescuePublished.res.stdout + otherRescuePublished.res.stderr);
      assert.match(otherRescuePublished.res.stdout, /published after/);
    },
    // 14. Main with pipeline cancelled, same-SHA main-natives-linux other & rescue still in_progress at deadline -> deterministic clean handoff (exit 0).
    async () => {
      const otherRescueHandoff = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"],
        missingTicks: [["launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "200 in_progress ",
        mnJobs: '{"jobs":[{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null},{"name":"publish (linux-x64 · rescue)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(otherRescueHandoff.res.status, 0, otherRescueHandoff.res.stdout + otherRescueHandoff.res.stderr);
      assert.match(otherRescueHandoff.res.stdout, /handing off cleanly to downstream jobs/);
    },
    // 15. Cross-SHA rapid-merge (Commit A touched launcher -> main-natives-linux 300 active; Commit B did not touch
    // launcher so same-SHA mn_run is empty, and Commit C superseded B's pipeline -> completed cancelled): B keeps
    // polling native.ts missing and exits 0 once its exact content key lands, but refuses blind handoff (exit 1)
    // if the same-slot cross-SHA job (e.g. a different key K2 or runner-only) has not published K1 by deadline.
    async () => {
      const crossShaPublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(crossShaPublished.res.status, 0, crossShaPublished.res.stdout + crossShaPublished.res.stderr);
      assert.match(crossShaPublished.res.stdout, /published after/);
    },
    async () => {
      const crossShaSameSlotWrongKey = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaSameSlotWrongKey.res.status, 1, crossShaSameSlotWrongKey.res.stdout + crossShaSameSlotWrongKey.res.stderr);
      assert.match(crossShaSameSlotWrongKey.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
    },
    // 16. Cross-SHA fallback via active branch=main pipeline.yml: waits and exits 0 once B's exact content key lands,
    // but fails fast at deadline if still missing (same-slot cross-SHA pipeline never authorizes blind handoff).
    async () => {
      const crossShaPipelinePublished = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"], []],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "301 in_progress ",
        branchPipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        branchMnRun: "",
        sleepEpochs: [1000, 1001, 1002],
      });
      assert.equal(crossShaPipelinePublished.res.status, 0, crossShaPipelinePublished.res.stdout + crossShaPipelinePublished.res.stderr);
      assert.match(crossShaPipelinePublished.res.stdout, /published after/);
      assert.ok(crossShaPipelinePublished.log.some((l) => l.includes("pipeline.yml/runs?branch=main&event=push")));
    },
    async () => {
      const crossShaPipelineWrongKey = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "301 in_progress ",
        branchPipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · other)","status":"in_progress","conclusion":null}]}',
        branchMnRun: "",
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaPipelineWrongKey.res.status, 1, crossShaPipelineWrongKey.res.stdout + crossShaPipelineWrongKey.res.stderr);
      assert.match(crossShaPipelineWrongKey.res.stdout, /failing fast instead of fanning out doomed downstream jobs/);
    },
    // 17. Negative guard: cross-SHA main-natives-linux 300 finished plan and is ONLY building mesh (not other),
    // while Commit B's pipeline was cancelled and launcher:linux-x64 is still missing -> fails fast (exit 1).
    async () => {
      const crossShaUnrelatedSlot = await runWait({
        ref: "refs/heads/main",
        specs: ["launcher:linux-x64"],
        missingTicks: [["launcher:linux-x64"]],
        pipeRun: "100 completed cancelled",
        pipeJobs: '{"jobs":[]}',
        mnRun: "",
        branchPipeRun: "",
        branchMnRun: "300 in_progress ",
        branchMnJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"publish (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(crossShaUnrelatedSlot.res.status, 1, crossShaUnrelatedSlot.res.stdout + crossShaUnrelatedSlot.res.stderr);
      assert.match(crossShaUnrelatedSlot.res.stdout, /launcher:linux-x64/);
    },
    // 18. wait-shell.sh also recognizes decoupled natives-build-linux job names on PR branches and main.
    async () => {
      const hostSplitPr = await runWait({
        ref: "refs/heads/feat/test",
        specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
        missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
        pipeRun: "100 in_progress ",
        pipeJobs: '{"jobs":[{"name":"natives-build-linux (linux-x64 · shell)","status":"in_progress","conclusion":null},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
        sleepEpochs: [1000, 1015],
      });
      assert.equal(hostSplitPr.res.status, 0, hostSplitPr.res.stdout + hostSplitPr.res.stderr);
      assert.match(hostSplitPr.res.stdout, /handing off cleanly to downstream jobs/);
    },
  ]);
});

test("wait-shell.sh under with-timeout.sh hands off (exit 0, not 124) even when an ordinary missing probe hangs past deadline", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wait-shell-timeout-handoff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), tickFile = join(dir, "tick");
  mkdirSync(bin, { recursive: true });
  writeFileSync(tickFile, "0");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  # Tick 0 (initial check) returns immediately; tick 1 (ordinary loop poll) hangs 15 s
  # (longer than outer JOB_END - 5 = +13 s) to prove run_bounded cuts it at JOB_END - 11 (+7 s; >=6 s tick-0 margin) and hands off 0.
  if [ "$n" -gt 0 ]; then sleep 15; fi
  echo "shell-station:linux-arm64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) printf '100 queued \\n' ;;
    *main-natives-linux.yml/runs*) printf '200 in_progress \\n' ;;
    *actions/runs/100/jobs*) printf '{"jobs":[]}\\n' ;;
    *actions/runs/200/jobs*) printf '{"jobs":[{"name":"publish (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}\\n' ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  const jobEnd = Math.floor(Date.now() / 1000) + 18;
  const res = spawnSync("bash", [
    join(root, "scripts/with-timeout.sh"),
    `@${jobEnd - 5}`,
    "bash",
    join(root, "scripts/wait-shell.sh"),
    "shell-station:linux-arm64",
  ], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(jobEnd),
      GITHUB_REPOSITORY: "AFK-surf/monoid",
      GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: "deadbeef",
      GH_TOKEN: "test-token",
      WAIT_SHELL_POLL_SLEEP: "1",
      WAIT_SHELL_NO_RUN_GRACE: "0",
      WAIT_SHELL_RESERVE: "12",
    },
  });
  assert.equal(res.status, 0, `expected handoff 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /handing off cleanly to downstream jobs/);
});

test("native.ts REST fallback ignores 0-byte starter assets and concurrent upload conflict skips --clobber", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "native-starter-conflict-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), cache = join(dir, "cache"), ghLog = join(dir, "gh.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(ghLog, "");

  const meshKey = key("mesh", "linux-x64");
  const meshAsset = `mesh-linux-x64-${meshKey}.tar.gz`;
  const cachedDir = join(cache, "mesh", `linux-x64-${meshKey}`);
  mkdirSync(cachedDir, { recursive: true });
  writeFileSync(join(cachedDir, "mesh.node"), "fake-mesh-binary");
  writeFileSync(join(cachedDir, "manifest.json"), JSON.stringify({ from: "built" }));

  const runWithServer = async (mode: "starter" | "conflict" | "broken-starter", cmdArgs: string[], extraEnv: Record<string, string> = {}) => {
    let graphqlCalls = 0;
    const deleted: number[] = [];
    const srv = createServer((req, res) => {
      if (req.url === "/graphql") {
        graphqlCalls++;
        if (mode === "starter") {
          res.writeHead(502); res.end("bad gateway"); return;
        }
        const found = mode === "conflict" && graphqlCalls >= 3 ? [{ name: meshAsset, size: 1234 }] : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: { repository: { release: { a0: { nodes: found } } } } }));
        return;
      }
      if (req.url === "/repos/AFK-surf/monoid/releases/tags/native-artifacts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: 42, assets: [] }));
        return;
      }
      if (req.url?.startsWith("/repos/AFK-surf/monoid/releases/42/assets")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ id: 7, name: meshAsset, created_at: "2026-12-05T00:00:00Z", size: 0, state: "starter" }]));
        return;
      }
      if (req.method === "DELETE" && req.url === "/repos/AFK-surf/monoid/releases/assets/7") {
        deleted.push(7);
        res.writeHead(204); res.end();
        return;
      }
      res.writeHead(404); res.end("not found");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      return await new Promise<{ status: number; stdout: string; stderr: string; deleted: number[] }>((resolve, reject) => {
        const child = spawn(process.execPath, [join(root, "scripts/native.ts"), ...cmdArgs], {
          cwd: root,
          env: {
            ...process.env,
            ...extraEnv,
            STILLFAIL_NATIVE_GITHUB_API: base,
            STILLFAIL_NATIVE_STORE: `${base}/store-404`,
            STILLFAIL_NATIVE_REPO: "AFK-surf/monoid",
            STILLFAIL_NATIVE_CACHE: cache,
            STILLFAIL_NATIVE_UPLOAD_RETRY_MS: "0",
            GH_TOKEN: "test-token",
            GITHUB_TOKEN: "",
          },
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += String(d); });
        child.stderr.on("data", (d) => { stderr += String(d); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr, deleted }));
      });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  };

  // Case 1: GraphQL 502 -> REST returns size=0 state=starter -> must still report missing.
  const starterRes = await runWithServer("starter", ["missing", "mesh:linux-x64"]);
  assert.equal(starterRes.status, 0, starterRes.stderr);
  assert.equal(starterRes.stdout.trim(), "mesh:linux-x64", starterRes.stdout + starterRes.stderr);

  // Case 2: Concurrent publisher wins before gh release upload -> upload returns already_exists,
  // post-error GraphQL confirms complete asset -> must NOT retry with --clobber and must succeed.
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog}"
echo "HTTP 422: already_exists" >&2
exit 1
`);
  chmodSync(join(bin, "gh"), 0o755);
  const conflictRes = await runWithServer("conflict", ["ensure", "--publish", "mesh:linux-x64"], {
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(conflictRes.status, 0, conflictRes.stdout + conflictRes.stderr);
  assert.match(conflictRes.stdout, /published already/);
  const ghCalls = readFileSync(ghLog, "utf8").split("\n").filter(Boolean);
  assert.equal(ghCalls.length, 1, `expected single upload attempt with no --clobber retry:\n${ghCalls.join("\n")}`);
  assert.ok(!ghCalls[0]!.includes("--clobber"), ghCalls[0]);

  // Case 3: Broken 0-byte starter asset causes attempt 1 to fail -> deletes broken asset by ID (7)
  // and retries attempt 2 cleanly without --clobber.
  const ghLog2 = join(dir, "gh2.log"), ghTry = join(dir, "gh2.try");
  writeFileSync(ghLog2, "");
  writeFileSync(ghTry, "0");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${ghLog2}"
n=$(cat "${ghTry}")
echo $((n + 1)) > "${ghTry}"
if [ "$n" -eq 0 ]; then
  echo "HTTP 422: already_exists" >&2
  exit 1
fi
exit 0
`);
  chmodSync(join(bin, "gh"), 0o755);
  const starterCleanRes = await runWithServer("broken-starter", ["ensure", "--publish", "mesh:linux-x64"], {
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(starterCleanRes.status, 0, starterCleanRes.stdout + starterCleanRes.stderr);
  assert.deepEqual(starterCleanRes.deleted, [7]);
  const ghCalls2 = readFileSync(ghLog2, "utf8").split("\n").filter(Boolean);
  assert.equal(ghCalls2.length, 2, ghCalls2.join("\n"));
  assert.ok(ghCalls2.every((c) => !c.includes("--clobber")), ghCalls2.join("\n"));
});

test("acquire-pipeline-natives.sh waits on main until non-runner parts publish", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-main-mesh-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), tickFile = join(dir, "tick");
  mkdirSync(bin, { recursive: true });
  writeFileSync(tickFile, "0");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "0123456789abcdef01234567"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  if [ "$n" -lt 2 ]; then echo "mesh:linux-x64"; fi
  exit 0
fi
exec "${realNode}" "$@"
`);
  chmodSync(join(bin, "node"), 0o755);
  const run = spawnSync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "mesh"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      JOB_END: String(Math.floor(Date.now() / 1000) + 120),
      GITHUB_REF: "refs/heads/main",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.match(run.stdout, /published mesh:linux-x64 after/);
  assert.equal(readFileSync(tickFile, "utf8").trim(), "3");
});

test("acquire-pipeline-natives.sh builds missing linux-x64 launcher locally on branches without waiting on gh", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-branch-launcher-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), targetDir = join(dir, "cargo-target"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "abcdef0123456789abcdef01"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "launcher:linux-x64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
  writeFileSync(join(bin, "cargo"), `#!/usr/bin/env bash
echo "cargo:$*" >> "${logFile}"
mkdir -p "${targetDir}/debug"
printf '#!/bin/sh\necho stillfail-station-test\n' > "${targetDir}/debug/stillfail-station"
chmod +x "${targetDir}/debug/stillfail-station"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh:$*" >> "${logFile}"
exit 99
`);
  for (const name of ["node", "uname", "cargo", "gh"]) chmodSync(join(bin, name), 0o755);
  const run = spawnSync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "70", out, "launcher", "mesh"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CARGO_TARGET_DIR: targetDir,
      JOB_END: String(Math.floor(Date.now() / 1000) + 180),
      GITHUB_REF: "refs/pull/10968/merge",
      GITHUB_SHA: "deadbeef",
      GITHUB_REPOSITORY: "AFK-surf/monoid",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 1, calls.join("\n"));
  assert.match(calls[0]!, /^cargo:build --locked --manifest-path station\/native\/launcher\/Cargo\.toml --bin stillfail-station$/);
  const archive = join(out, "launcher-linux-x64-abcdef0123456789abcdef01.tar.gz");
  const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-station"]);
});

test("acquire-pipeline-natives.sh builds missing linux-x64 stillfail-cli locally on branches and main without waiting", { skip: process.platform === "win32" }, (t) => {
  for (const ref of ["refs/pull/11047/merge", "refs/heads/main"]) {
    const dir = mkdtempSync(join(tmpdir(), "acquire-cli-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bin = join(dir, "bin"), out = join(dir, "out"), logFile = join(dir, "calls.log");
    // (a checkout of the script alone, its pion/cli's build a stand-in's)
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "pion/cli/scripts"), { recursive: true });
    writeFileSync(join(dir, "scripts/acquire-pipeline-natives.sh"), readFileSync(join(root, "scripts/acquire-pipeline-natives.sh")));
    writeFileSync(join(dir, "pion/cli/scripts/build.sh"), `echo "build:$1 pinned=$PION_REQUIRE_PINNED cc=$CLI_HOST_CC" >> "${logFile}"\nprintf cli > "$2"\n`);
    writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
case "$2" in key) echo "$3-0123456789abcdef" ;; missing) echo "cli:linux-x64" ;; *) exit 98 ;; esac
`);
    writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh:$*" >> "${logFile}"
exit 99
`);
    for (const name of ["node", "uname", "gh"]) chmodSync(join(bin, name), 0o755);
    const run = spawnSync("bash", ["scripts/acquire-pipeline-natives.sh", "linux-x64", "70", out, "runner", "cli"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        JOB_END: String(Math.floor(Date.now() / 1000) + 180),
        GITHUB_REF: ref,
        GITHUB_SHA: "deadbeef",
        GITHUB_REPOSITORY: "AFK-surf/monoid",
        ACQUIRE_POLL_SLEEP: "60",
        CLI_HOST_CC: "1",
      },
    });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(readFileSync(logFile, "utf8"), "build:linux-x64 pinned=1 cc=\n", ref);
    const archive = join(out, "cli-linux-x64-cli-0123456789abcdef.tar.gz");
    const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-cli"], list.stderr);
  }
});

test("acquire-pipeline-natives.sh on main builds missing linux-x64 launcher immediately without polling and preserves runner fallback", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "acquire-main-fallback-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), targetDir = join(dir, "cargo-target"), logFile = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then
  echo "$3-0123456789abcdef"
  exit 0
fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then
  echo "missing:$*" >> "${logFile}"
  echo "launcher:linux-x64 runner:linux-x64"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "uname"), `#!/usr/bin/env bash
if [ "$1" = "-s" ]; then echo Linux; elif [ "$1" = "-m" ]; then echo x86_64; else echo Linux; fi
`);
  writeFileSync(join(bin, "cargo"), `#!/usr/bin/env bash
echo "cargo:$*" >> "${logFile}"
if [[ "$*" == *"launcher/Cargo.toml"* ]]; then
  mkdir -p "${targetDir}/debug"
  printf '#!/bin/sh\necho launcher\n' > "${targetDir}/debug/stillfail-station"
  chmod +x "${targetDir}/debug/stillfail-station"
else
  exit 1
fi
`);
  for (const name of ["node", "uname", "cargo"]) chmodSync(join(bin, name), 0o755);
  const run = spawnSync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "70", out, "launcher", "runner"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CARGO_TARGET_DIR: targetDir,
      JOB_END: String(Math.floor(Date.now() / 1000) + 180),
      GITHUB_REF: "refs/heads/main",
      ACQUIRE_POLL_SLEEP: "60",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const calls = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(calls.length, 3, calls.join("\n"));
  assert.match(calls[0]!, /^missing:scripts\/native\.ts missing launcher:linux-x64 runner:linux-x64$/);
  assert.match(calls[1]!, /launcher\/Cargo\.toml/);
  assert.match(calls[2]!, /runner\/Cargo\.toml/);
  const list = spawnSync("tar", ["-tzf", join(out, "launcher-linux-x64-launcher-0123456789abcdef.tar.gz")], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split("\n"), ["stillfail-station"]);
});

test("main-natives-linux.yml push paths cover every watched native input file", () => {
  const yml = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const pathsBlock = /paths:\n((?:      - .+\n)+)/.exec(yml);
  assert.ok(pathsBlock, "main-natives-linux.yml has on.push.paths");
  const patterns = pathsBlock[1]!.trim().split("\n").map((l) => l.replace(/^\s*-\s*"?([^"]+)"?\s*$/, "$1"));
  const matches = (file: string) => patterns.some((p) => {
    if (p.endsWith("/**")) return file.startsWith(p.slice(0, -2));
    return file === p;
  });
  const watchedParts = [
    "shell-station", "shell-apple", "shell-apple-station", "shell",
    "mesh", "launcher", "runner", "rescue", "screen", "screen-linux",
    "archive-rs", "station-load", "iroh-wasm", "helper",
  ];
  const inputs = [...new Set(watchedParts.flatMap((part) => inputsByGit(inputsOf(part)).map(([file]) => file)))];
  assert.ok(inputs.length > 50, `${inputs.length} input files`);
  const uncovered = inputs.filter((f) => !matches(f));
  assert.deepEqual(uncovered, [], `main-natives-linux.yml paths missing: ${uncovered.join(", ")}`);
  // main-natives-linux.yml checks all `--linux --mac` parts so blocked main pipelines never strand cross/Mac/reader keys.
  const mnMissingMatch = /missing="\$\(node scripts\/native\.ts missing ([^"]+)\)"/.exec(yml);
  assert.ok(mnMissingMatch, "main-natives-linux.yml runs node scripts/native.ts missing");
  assert.deepEqual(mnMissingMatch[1]!.trim().split(/\s+/), ["--linux", "--mac"]);
  // pion-station-main.yml still watches the exact 6 Linux station specs it consumes on main.
  const expectedTargets = ["shell-station:linux-x64", "shell-station:linux-arm64", "mesh:linux-x64", "launcher:linux-x64", "runner:linux-x64", "rescue:linux-x64"];
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  const shellCheckWantMatch = /if \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\n\s+want=\(([^)]+)\)/.exec(mainPion);
  assert.ok(shellCheckWantMatch, "pion-station-main.yml shell-check defines main want=(...)");
  assert.deepEqual(shellCheckWantMatch[1]!.trim().split(/\s+/), expectedTargets);
  const waitShellMainMatch = /if \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\n\s+bash scripts\/with-timeout\.sh @\$\(\(JOB_END - 5\)\) bash scripts\/wait-shell\.sh ([^\n]+)/.exec(mainPion);
  assert.ok(waitShellMainMatch, "pion-station-main.yml wait-shell invokes wait-shell.sh on main");
  assert.deepEqual(waitShellMainMatch[1]!.trim().split(/\s+/), expectedTargets);
  assert.match(
    mainPion,
    /other_parts=\(runner mesh\)\n\s+\[ "\$NEED_RESCUE" = "true" \] && other_parts\+=\(rescue\)(?:\n\s+\[ "\$[A-Z0-9_]+" = "true" \] && other_parts\+=\([a-z0-9-]+\))*\n\s+bash scripts\/acquire-pipeline-natives\.sh linux-x64 70 "\$RUNNER_TEMP\/natives-other" "\$\{other_parts\[@\]\}"/,
  );
});

test("main-natives-linux.yml plan partitions every --linux and --mac part without drops or duplicates", () => {
  const yml = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const scriptMatch = /      - id: plan\n        env:\n          GH_TOKEN: \$\{\{ github\.token \}\}\n        run: \|\n((?:          .*\n|\n)+?)\n  publish:/.exec(yml);
  assert.ok(scriptMatch, "extracts plan bash script from main-natives-linux.yml");
  const planScript = scriptMatch[1]!
    .replace(/^          /gm, "")
    .replace(/\$\{\{ vars\.MINI1 \}\}/g, "on");
  const linuxParts = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "parts", "--linux"], { cwd: root, encoding: "utf8" });
  const macParts = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "parts", "--mac"], { cwd: root, encoding: "utf8" });
  assert.equal(linuxParts.status, 0, linuxParts.stderr);
  assert.equal(macParts.status, 0, macParts.stderr);
  const expected = [...linuxParts.stdout.trim().split(/\s+/), ...macParts.stdout.trim().split(/\s+/)].filter(Boolean);
  assert.ok(expected.length >= 50, `expected >= 50 parts, got ${expected.length}`);

  const runPlan = (missingStdout: string, eventName: string, ghStub = "") => {
    const tmp = mkdtempSync(join(tmpdir(), "mn-plan-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      writeFileSync(join(tmp, "missing.txt"), missingStdout);
      writeFileSync(join(bin, "node"), `#!/bin/sh\ncat "${join(tmp, "missing.txt")}"\n`);
      chmodSync(join(bin, "node"), 0o755);
      writeFileSync(join(bin, "gh"), `#!/bin/sh\n${ghStub || "exit 1"}\n`);
      chmodSync(join(bin, "gh"), 0o755);
      const outPath = join(tmp, "github_output");
      writeFileSync(outPath, "");
      const res = spawnSync("bash", ["-c", planScript], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: outPath,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_REPOSITORY: "AFK-surf/monoid",
          GITHUB_SHA: "deadbeef",
        },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const out: Record<string, string> = {};
      for (const line of readFileSync(outPath, "utf8").split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // Full --linux --mac set on workflow_dispatch: 100% covered, 0 dropped, 0 duplicated, wait-shell labels preserved.
  const full = runPlan(expected.join("\n") + "\n", "workflow_dispatch");
  const s1 = JSON.parse(full.matrix!).include as Array<{ parts: string; label: string; slot: string; family: string }>;
  const s2 = JSON.parse(full.readers_matrix!).include as Array<{ parts: string; label: string; target: string; cas_slot: string }>;
  const labels1 = new Set(s1.map((e) => e.label));
  for (const req of ["linux-x64 · shell", "linux-arm64 · shell", "linux-x64 · mesh", "linux-x64 · rescue", "linux-x64 · other"]) {
    assert.ok(labels1.has(req), `stage-1 missing wait-shell label ${req}`);
  }
  const labels2 = new Set(s2.map((e) => e.label));
  for (const req of ["linux-x64 · readers", "linux-arm64 · readers", "win32-x64 · readers", "win32-arm64 · readers", "linux-x64 · harness"]) {
    assert.ok(labels2.has(req), `stage-2 missing reader label ${req}`);
  }
  const planned = [
    ...s1.flatMap((e) => e.parts.split(/\s+/)),
    ...s2.flatMap((e) => e.parts.split(/\s+/)),
    ...(full.missing_mac_list ? full.missing_mac_list.split(/\s+/) : []),
    ...(full.missing_mac_reader_list ? full.missing_mac_reader_list.split(/\s+/) : []),
    ...(full.missing_mac_shell_station_list ? full.missing_mac_shell_station_list.split(/\s+/) : []),
    ...(full.missing_mac_station_pion_list ? full.missing_mac_station_pion_list.split(/\s+/) : []),
  ].filter(Boolean);
  assert.equal(planned.length, expected.length, "no duplicate specs across planned buckets");
  assert.deepEqual([...planned].sort(), [...expected].sort());
  assert.equal(full.mac_runner, '["self-hosted","quick"]');

  // Empty missing list emits valid empty outputs.
  const empty = runPlan("", "workflow_dispatch");
  assert.equal(empty.matrix, '{"include":[]}');
  assert.equal(empty.readers_matrix, '{"include":[]}');
  assert.equal(empty.missing_mac_list, "");
  assert.equal(empty.missing_mac_station_pion_list, "");

  // Active same-SHA pipeline plan skips duplicate publishing on push and schedule.
  const skipped = runPlan(
    "shell-station:linux-x64\nshell-apple:darwin-arm64\n",
    "push",
    'case "$*" in *pipeline.yml/runs*head_sha=deadbeef*event=push*) echo "999 in_progress " ;; */jobs*) echo "in_progress " ;; esac',
  );
  assert.equal(skipped.matrix, '{"include":[]}');
  assert.equal(skipped.readers_matrix, '{"include":[]}');
  assert.equal(skipped.missing_mac_list, "");

  const skippedSchedule = runPlan(
    "station-pion:linux-x64\nstation-pion:darwin-arm64\n",
    "schedule",
    'case "$*" in *pipeline.yml/runs*) echo "999 in_progress " ;; */jobs*) echo "completed success" ;; esac',
  );
  assert.equal(skippedSchedule.matrix, '{"include":[]}');
  assert.equal(skippedSchedule.readers_matrix, '{"include":[]}');
  assert.equal(skippedSchedule.missing_mac_station_pion_list, "");

  // Completed pipeline run (even success) or queued pipeline run does NOT block schedule sweep.
  const publishedAfterCompleted = runPlan(
    "station-pion:linux-x64\nstation-pion:darwin-arm64\n",
    "schedule",
    'case "$*" in *pipeline.yml/runs*) echo "999 completed success" ;; */jobs*) exit 1 ;; esac',
  );
  assert.equal(JSON.parse(publishedAfterCompleted.readers_matrix!).include.length, 1);
  assert.equal(publishedAfterCompleted.missing_mac_station_pion_list, "station-pion:darwin-arm64");

  const publishedWhenQueued = runPlan(
    "station-pion:linux-x64\n",
    "schedule",
    'case "$*" in *main-natives-linux.yml/runs*) echo "1" ;; *pipeline.yml/runs*) echo "999 queued " ;; */jobs*) echo "queued " ;; esac',
  );
  assert.equal(JSON.parse(publishedWhenQueued.readers_matrix!).include.length, 1);

  // Schedule stops retrying once the same SHA already has >= 2 failed schedule runs (protects shared Mac runner).
  const cappedSchedule = runPlan(
    "station-pion:darwin-arm64\n",
    "schedule",
    'case "$*" in *main-natives-linux.yml/runs*) echo "2" ;; *) exit 1 ;; esac',
  );
  assert.equal(cappedSchedule.matrix, '{"include":[]}');
  assert.equal(cappedSchedule.readers_matrix, '{"include":[]}');
  assert.equal(cappedSchedule.missing_mac_station_pion_list, "");
  assert.match(yml, /schedule:\n\s+- cron: "\*\/15 \* \* \* \*"/);
});

test("pion-tui.yml and pion-wasm-vm.yml do not double-trigger internal PRs on both push ** and pull_request", () => {
  for (const wf of ["pion-tui.yml", "pion-wasm-vm.yml"]) {
    const yml = readFileSync(join(root, ".github/workflows", wf), "utf8");
    assert.match(yml, /on:\n\s+push:\n\s+branches: \[main\]/, `${wf} should scope push to main when pull_request is present`);
    assert.match(yml, /\n  pull_request:\n/, `${wf} keeps pull_request coverage`);
  }
});

test("pipeline.yml plan splits linux-x64+wasm32 from cross targets and scopes branch natives to consumers", { skip: process.platform === "win32" }, () => {
  const yml = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const envVars: Record<string, string> = {};
  for (const m of yml.matchAll(/^ {2}(BRANCH_[A-Z0-9_]+): (.+)$/gm)) {
    envVars[m[1]!] = m[2]!.trim();
  }
  const scriptMatch = /      - id: natives\n        env:\n          GH_TOKEN: \$\{\{ github\.token \}\}\n        run: \|\n((?:          .*\n|\n)+?)      # On main, restore cached Windows Pion updaters/.exec(yml);
  assert.ok(scriptMatch, "extracts plan natives script from pipeline.yml");
  const script = scriptMatch[1]!
    .replace(/^          /gm, "")
    .replace(/\$\{\{ vars\.MINI1 \}\}/g, "on");

  const linuxParts = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "parts", "--linux"], { cwd: root, encoding: "utf8" });
  const macParts = spawnSync(process.execPath, [join(root, "scripts/native.ts"), "parts", "--mac"], { cwd: root, encoding: "utf8" });
  assert.equal(linuxParts.status, 0, linuxParts.stderr);
  assert.equal(macParts.status, 0, macParts.stderr);
  const allLinux = linuxParts.stdout.trim().split(/\s+/).filter(Boolean);
  const allMac = macParts.stdout.trim().split(/\s+/).filter(Boolean);
  const allParts = [...allLinux, ...allMac];

  const runNativesPlan = (ref: string, planFlags: Record<string, string>, event = "push") => {
    const tmp = mkdtempSync(join(tmpdir(), "pipe-natives-plan-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      // Stub `node scripts/native.ts missing <args...>` by resolving missingWanted(args) against allParts (pretend everything wanted is missing).
      writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
exec "${process.execPath}" -e '
import { missingWanted } from ${JSON.stringify(join(root, "scripts/native.ts"))};
for (const [p, t] of missingWanted(process.argv.slice(1))) console.log(p + ":" + t);
' -- "\${@:3}"
`);
      chmodSync(join(bin, "node"), 0o755);
      const planText = Object.entries(planFlags).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
      writeFileSync(join(tmp, "plan"), planText);
      const outPath = join(tmp, "github_output");
      writeFileSync(outPath, "");
      const res = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          ...envVars,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: outPath,
          GITHUB_REF: ref,
          GITHUB_EVENT_NAME: event,
        },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const out: Record<string, string> = {};
      for (const line of readFileSync(outPath, "utf8").split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return out;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  // 1. Main with all 54 parts missing: linux-x64 + wasm32 land in linux_host_matrix / linux_host_readers_matrix,
  //    cross targets land in linux_matrix / linux_readers_matrix, 0 drops, 0 duplicates.
  const mainOut = runNativesPlan("refs/heads/main", {});
  const host1 = JSON.parse(mainOut.linux_host_matrix!).include as Array<{ target: string; parts: string }>;
  const host2 = JSON.parse(mainOut.linux_host_readers_matrix!).include as Array<{ target: string; parts: string }>;
  const cross1 = JSON.parse(mainOut.linux_matrix!).include as Array<{ target: string; parts: string }>;
  const cross2 = JSON.parse(mainOut.linux_readers_matrix!).include as Array<{ target: string; parts: string }>;
  assert.ok(host1.length > 0 && host1.every((e) => e.target === "linux-x64" || e.target === "wasm32"), JSON.stringify(host1));
  assert.ok(host2.length > 0 && host2.every((e) => e.target === "linux-x64"), JSON.stringify(host2));
  assert.ok(cross1.length > 0 && cross1.every((e) => e.target !== "linux-x64" && e.target !== "wasm32"), JSON.stringify(cross1));
  assert.ok(cross2.length > 0 && cross2.every((e) => e.target !== "linux-x64" && e.target !== "wasm32"), JSON.stringify(cross2));
  const mainPlanned = [
    ...host1.flatMap((e) => e.parts.split(/\s+/)),
    ...host2.flatMap((e) => e.parts.split(/\s+/)),
    ...cross1.flatMap((e) => e.parts.split(/\s+/)),
    ...cross2.flatMap((e) => e.parts.split(/\s+/)),
    ...(mainOut.missing_win_list ? mainOut.missing_win_list.split(/\s+/) : []),
    ...(mainOut.missing_harness_list ? mainOut.missing_harness_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_list ? mainOut.missing_mac_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_reader_list ? mainOut.missing_mac_reader_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_shell_station_list ? mainOut.missing_mac_shell_station_list.split(/\s+/) : []),
    ...(mainOut.missing_mac_station_pion_list ? mainOut.missing_mac_station_pion_list.split(/\s+/) : []),
  ].filter(Boolean);
  assert.equal(mainPlanned.length, allParts.length, "no duplicate specs on main");
  assert.deepEqual([...mainPlanned].sort(), [...allParts].sort());

  const stationFlags = { station: "true", station_host_macos: "true", station_windows_test: "true" };
  const pr = runNativesPlan("refs/pull/42/merge", { ...stationFlags, core_tests: "true" }, "pull_request");
  for (const key of ["mac", "mac_reader", "mac_shell_station", "mac_station_pion", "mac_main", "win"]) {
    assert.equal(pr[`missing_${key}_list`], "", key);
  }
  assert.doesNotMatch(pr.branch_manifests!, /win32|mac|ios|android/);
  assert.equal(pr.missing_harness_list, "pion-harness:linux-x64");
  assert.match(pr.linux_host_matrix!, /screen-linux:linux-x64/);
  assert.match(pr.linux_host_matrix!, /iroh-wasm:wasm32/);
  assert.match(pr.linux_host_readers_matrix!, /station-pion:linux-x64/);
  // The portable station host test still consumes this one cross build.
  assert.deepEqual(JSON.parse(pr.linux_matrix!).include.map((e: { parts: string }) => e.parts), ["shell-station:linux-arm64"]);
  assert.equal(pr.linux_readers_matrix, '{"include":[]}');
  assert.equal(runNativesPlan("refs/pull/42/merge", {}, "pull_request").linux_matrix, '{"include":[]}');
  const queue = runNativesPlan("refs/heads/gh-readonly-queue/main/pr-42", { ...stationFlags, core_tests: "true" }, "merge_group");
  assert.equal(queue.missing_harness_list, "pion-harness:linux-x64");
  assert.match(queue.linux_matrix!, /win32-arm64/);
  assert.match(queue.linux_matrix!, /win32-x64/);
  assert.match(queue.linux_readers_matrix!, /station-pion:linux-arm64/);
  assert.match(queue.missing_mac_list!, /darwin-arm64/);
  assert.match(queue.missing_mac_reader_list!, /pion-reader:darwin-arm64/);
  assert.match(queue.missing_win_list!, /pion-reader:win32-x64/);

  // 2. Non-station PR branch: zero cross-builds (no win32-*, linux-arm64, android-arm64), no Apple jobs.
  const quietBranch = runNativesPlan("refs/heads/feat/ui-only", {
    station: "false",
    station_windows_test: "false",
    release_smoke: "false",
    mac_build_macos: "false",
    check_mac: "false",
    station_host_macos: "false",
    core_tests: "false",
  });
  assert.equal(quietBranch.linux_matrix, '{"include":[]}', "non-station branch builds zero cross targets");
  assert.equal(quietBranch.linux_readers_matrix, '{"include":[]}');
  assert.equal(quietBranch.missing_win_list, "");
  assert.equal(quietBranch.missing_mac_shell_station_list, "");

  // 3. Branch with station_host_macos=true (and station=false): plans the station shell and CLI without natives-mac-main.
  const macHostBranch = runNativesPlan("refs/heads/feat/host-test", {
    station: "false",
    station_windows_test: "false",
    release_smoke: "false",
    mac_build_macos: "false",
    check_mac: "false",
    station_host_macos: "true",
    core_tests: "false",
  });
  assert.equal(macHostBranch.missing_mac_shell_station_list, "shell-apple-station:darwin-arm64");
  assert.equal(macHostBranch.missing_mac_reader_list, "cli:darwin-arm64");
  assert.equal(macHostBranch.natives_mac_reader, "needed");
  assert.ok(macHostBranch.branch_manifests!.split(" ").includes("natives-mac-reader"));
  assert.equal(macHostBranch.missing_mac_list, "");
  assert.equal(macHostBranch.missing_mac_main_list, "");
  assert.equal(macHostBranch.linux_matrix, '{"include":[]}');

  const stationAndHost = runNativesPlan("refs/heads/feat/station-host", { station: "true", station_host_macos: "true" });
  assert.equal(stationAndHost.missing_mac_reader_list, "pion-reader:darwin-arm64 cli:darwin-arm64");

  // 4. Branch with station_windows_test=true (and station=false): plans win32-x64 + win32-arm64 + win readers, never android-arm64.
  const winTestBranch = runNativesPlan("refs/heads/feat/win-host-test", {
    station: "false",
    station_windows_test: "true",
    release_smoke: "false",
    mac_build_macos: "false",
    check_mac: "false",
    station_host_macos: "false",
    core_tests: "false",
  });
  assert.ok(winTestBranch.linux_matrix!.includes("win32-x64") && winTestBranch.linux_matrix!.includes("win32-arm64"), winTestBranch.linux_matrix);
  assert.ok(!winTestBranch.linux_matrix!.includes("android-arm64"), "branch never builds android-arm64");
  assert.equal(winTestBranch.missing_win_list, "pion-reader:win32-x64 station-pion:win32-x64");

  // 5. Branch with release_smoke=true: includes screen-linux:linux-x64 in linux_host_matrix without cross-builds.
  const smokeBranch = runNativesPlan("refs/heads/feat/ci-smoke", {
    station: "false",
    station_windows_test: "false",
    release_smoke: "true",
    mac_build_macos: "false",
    check_mac: "false",
    station_host_macos: "false",
    core_tests: "false",
  });
  assert.ok(smokeBranch.linux_host_matrix!.includes("screen-linux:linux-x64"), smokeBranch.linux_host_matrix);
  assert.equal(smokeBranch.linux_matrix, '{"include":[]}');
});

test("pion-station-main token, engines, and rows-parity jobs reuse multi-call stillfail-pion symlink instead of ensuring standalone pion-reader", () => {
  const mainPion = readFileSync(join(root, ".github/workflows/pion-station-main.yml"), "utf8");
  for (const job of ["station-host-token", "station-host-engines", "station-host-rows-parity"]) {
    const start = mainPion.indexOf(`\n  ${job}:\n`);
    assert.ok(start >= 0, `missing ${job} job`);
    const rest = mainPion.slice(start + job.length + 5);
    const nextMatch = /\n  [a-z0-9_-]+:\n/.exec(rest);
    const body = nextMatch ? rest.slice(0, nextMatch.index) : rest;
    assert.doesNotMatch(body, /native\.ts ensure[^\n]*pion-reader:linux-x64/, `${job} must not build/ensure standalone pion-reader:linux-x64`);
    assert.match(body, /ln -sf "\$host_bin" "\$reader_bin"/, `${job} must link multi-call stillfail-pion -> $host_bin`);
  }
  const portStart = mainPion.indexOf("\n  station-host-portable:\n");
  assert.ok(portStart >= 0, "missing station-host-portable job");
  const portRest = mainPion.slice(portStart + 25);
  const portNext = /\n  [a-z0-9_-]+:\n/.exec(portRest);
  const portBody = portNext ? portRest.slice(0, portNext.index) : portRest;
  const portAcq = portBody.match(/acquire-pipeline-natives\.sh[^\n]+/)?.[0] ?? "";
  assert.match(portAcq, /\blauncher\b/, `station-host-portable must acquire launcher in parallel: ${portAcq}`);
  assert.match(portBody, /STILLFAIL_NATIVE_INBOX="\$RUNNER_TEMP\/natives-e2e"[\s\\]*\n?\s*node scripts\/native\.ts fetch launcher/, "station-host-portable must fetch launcher from natives-e2e inbox");
  // station-host runs launcher-install-guards-parity.test.ts, so it must acquire/ensure launcher even on branches
  // that modify station/native/launcher (where the new key is not yet published).
  const hostStart = mainPion.indexOf("\n  station-host:\n");
  assert.ok(hostStart >= 0, "missing station-host job");
  const hostRest = mainPion.slice(hostStart + 16);
  const hostNext = /\n  [a-z0-9_-]+:\n/.exec(hostRest);
  const hostBody = hostNext ? hostRest.slice(0, hostNext.index) : hostRest;
  const hostAcq = hostBody.match(/acquire-pipeline-natives\.sh[^\n]+/)?.[0] ?? "";
  assert.match(hostAcq, /\blauncher\b/, `station-host must acquire launcher in parallel: ${hostAcq}`);
  assert.match(hostBody, /native\.ts ensure[^\n]*launcher:linux-x64/, "station-host must ensure launcher:linux-x64");
  assert.match(hostBody, /STILLFAIL_LAUNCHER=\$\(node scripts\/native\.ts file launcher linux-x64\)/, "station-host must export STILLFAIL_LAUNCHER");
  // station-host also runs builders-carry-permit-parity.test.ts, which reads STILLFAIL_PION_READER (else
  // `native.ts path pion-reader` cold-builds standalone pion-reader with Zig inside the 3m job whenever
  // client/shell or pion/station/packages change): reuse the multi-call stillfail-pion symlink.
  assert.doesNotMatch(hostBody, /native\.ts ensure[^\n]*pion-reader:linux-x64/, "station-host must not build/ensure standalone pion-reader:linux-x64");
  assert.match(hostBody, /ln -sf "\$binary" "\$reader_bin"/, "station-host must link multi-call stillfail-pion -> $binary");
  assert.match(hostBody, /STILLFAIL_PION_READER="\$reader_bin"/, "station-host must pass STILLFAIL_PION_READER=$reader_bin to host.tap");
});

test("pion-station gate jobs skip when build-linux was skipped due to wait-shell failure", () => {
  const wf = readFileSync(join(root, ".github/workflows/pion-station.yml"), "utf8");
  const expectedJobs = [
    "gate-data-2",
    "gate-data-1-replica",
    "gate-workers-sqlite",
    "gate-w8-sessions-1",
    "gate-w7-w8-sessions",
  ];
  const needsBuildLinux = (body: string): boolean => {
    const m = /^([ \t]+)needs:[ \t]*(.*)$/m.exec(body);
    if (!m) return false;
    const indent = m[1] ?? "";
    const rest = m[2] ?? "";
    const inline = rest.replace(/#.*$/, "").trim();
    if (inline) {
      if (inline.startsWith("[")) return /(^|[\s,\['"])build-linux($|[\s,\]'"])/.test(inline);
      return inline.replace(/^['"]|['"]$/g, "") === "build-linux";
    }
    const tail = body.slice(m.index + m[0].length);
    for (const line of tail.split("\n").slice(1)) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      const stripped = line.replace(/#.*$/, "");
      const lineIndent = /^[ \t]*/.exec(stripped)?.[0] ?? "";
      if (lineIndent.length < indent.length) break;
      const trimmed = stripped.slice(lineIndent.length).trim();
      if (lineIndent.length === indent.length && !trimmed.startsWith("-")) break;
      if (/^-[ \t]+['"]?build-linux['"]?$/.test(trimmed)) return true;
    }
    return false;
  };
  // Discover every job in pion-station.yml that lists build-linux in needs: (inline, scalar, or block list)
  const jobBlocks = [...wf.matchAll(/\n  ([a-z0-9_-]+):\n([\s\S]*?)(?=\n  [a-z0-9_-]+:\n|$)/g)];
  const buildLinuxConsumers = jobBlocks.flatMap((m) => {
    const name = m[1];
    const body = m[2];
    return name && body && needsBuildLinux(body) ? [{ name, body }] : [];
  });
  assert.deepEqual(
    buildLinuxConsumers.map((j) => j.name).sort(),
    [...expectedJobs].sort(),
    "update expectedJobs if new build-linux consumers are added to pion-station.yml",
  );
  const guardedExpr =
    "(needs.build-linux.result == 'success' || (needs.build-linux.result == 'skipped' && needs.pion-unit.outputs.run_build_linux != 'true'))";
  for (const { name, body } of buildLinuxConsumers) {
    const ifLine = body.match(/^\s+if:\s*(.+)$/m)?.[1] ?? "";
    assert.ok(ifLine.length > 0, `${name} must have a job-level if: guard`);
    assert.ok(
      ifLine.includes(guardedExpr),
      `${name} must require build-linux success whenever run_build_linux == 'true'`,
    );
    const remaining = ifLine.replace(guardedExpr, "");
    assert.doesNotMatch(
      remaining,
      /\bneeds\.build-linux\.result\b/,
      `${name} must not bypass the guarded build-linux result check elsewhere in if:`,
    );
  }
});

test("wait-shell and acquire-pipeline-natives find the run by PR head and verify the receipt by merge SHA", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-head-sha-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), out = join(dir, "out"), calls = join(dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(calls, "");
  const realNode = process.execPath;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "key" ]; then echo "0123456789abcdef01234567"; exit 0; fi
if [ "$1" = "scripts/native.ts" ] && [ "$2" = "missing" ]; then echo "mesh:linux-x64"; exit 0; fi
if [ "$1" = "scripts/native-handoff.mjs" ]; then
  printf 'handoff:%s\\n' "$*" >> "${calls}"
  touch "$3/mesh-linux-x64-0123456789abcdef01234567.tar.gz"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf 'gh:%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(555)}' ;;
    *actions/runs/555/artifacts*) printf 'natives-linux-x64-mesh-${mergeSha}\\n' ;;
    *actions/runs/555/jobs*) printf '{"jobs":[{"name":"natives-build-linux (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}' ;;
  esac
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "download" ]; then exit 0; fi
exit 1
`);
  chmodSync(join(bin, "node"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    JOB_END: String(Math.floor(Date.now() / 1000) + 180),
    GITHUB_REPOSITORY: "AFK-surf/monoid",
    GITHUB_REF: "refs/pull/42/merge",
    GITHUB_SHA: "mergecommit999",
    PIPELINE_HEAD_SHA: "prhead111",
    GH_TOKEN: "test-token",
  };
  const acq = spawnSync("bash", [join(root, "scripts/acquire-pipeline-natives.sh"), "linux-x64", "10", out, "mesh"], {
    cwd: root,
    encoding: "utf8",
    env,
  });
  assert.equal(acq.status, 0, acq.stderr + acq.stdout);
  const acqLog = readFileSync(calls, "utf8");
  assert.match(acqLog, /pipeline\.yml\/runs\?head_sha=prhead111&per_page=10/);
  assert.ok(acqLog.includes(`-n natives-linux-x64-mesh-${mergeSha} `));
  assert.ok(acqLog.includes(`handoff:scripts/native-handoff.mjs get ${out}/.mesh ${mergeSha} --targets linux-x64`));
  assert.doesNotMatch(acqLog, /&event=push/);
  assert.doesNotMatch(acqLog, /mergecommit999/);

  writeFileSync(calls, "");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf 'gh:%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) jq -r "$4" <<< '${prRuns(555)}' ;;
    *actions/runs/555/jobs*) printf '{"jobs":[{"name":"natives-build-linux (linux-x64 · mesh)","status":"in_progress","conclusion":null}]}' ;;
    *actions/runs/555/artifacts*) printf '{"artifacts":[{"name":"natives-linux-x64-mesh-${mergeSha}","expired":false}]}' ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(join(bin, "gh"), 0o755);
  const wait = spawnSync("bash", [join(root, "scripts/wait-shell.sh"), "mesh:linux-x64"], {
    cwd: root,
    encoding: "utf8",
    timeout: 10000,
    env: { ...env, WAIT_SHELL_POLL_SLEEP: "1", WAIT_SHELL_NO_RUN_GRACE: "0" },
  });
  assert.equal(wait.status, 0, wait.stderr + wait.stdout);
  const waitLog = readFileSync(calls, "utf8");
  assert.match(waitLog, /pipeline\.yml\/runs\?head_sha=prhead111&per_page=10/);
  assert.match(waitLog, /actions\/runs\/555\/artifacts/);
  assert.doesNotMatch(waitLog, /mergecommit999|&event=push/);
});

test("pion-station checks out the pipeline merge tree while pion-station-main still pins the PR head", () => {
  const expectedRef = "ref: ${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || '' }}";
  for (const [name, minCount] of [
    ["pion-station-main.yml", 12],
    ["pion-station.yml", 9],
  ] as const) {
    const wf = readFileSync(join(root, ".github/workflows", name), "utf8");
    if (name === "pion-station.yml") {
      assert.match(wf, /PIPELINE_HEAD_SHA: .*github\.event\.pull_request\.head\.sha/);
      assert.match(wf, /git rev-parse -q --verify HEAD\^1 \|\| git merge-base origin\/main HEAD/);
      assert.ok(!wf.includes(expectedRef));
    }
    const lines = wf.split("\n");
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const step = lines[i]!.trim();
      if (!/^(?:-\s+)?uses:\s*["']?actions\/checkout@/.test(step)) continue;
      assert.equal(step, "- uses: actions/checkout@v7", `${name}:${i + 1} must use actions/checkout@v7`);
      count++;
      if (name === "pion-station.yml") {
        assert.notEqual(lines[i + 1]?.trim(), "with:", "use the default checkout of github.sha");
        continue;
      }
      assert.equal(lines[i + 1]?.trim(), "with:", `${name}:${i + 1} actions/checkout@v7 must declare with:`);
      assert.equal(lines[i + 2]?.trim(), expectedRef, `${name}:${i + 1} actions/checkout@v7 must pin PR ref to head.sha`);
    }
    assert.ok(count >= minCount, `${name}: expected >= ${minCount} actions/checkout@v7 steps, got ${count}`);
  }
});

// The Pion builders' git credentials (pion.lock's private checkouts): PION_TOKEN as one more `GIT_CONFIG_*` header.
test("pionGitAuthEnv: no token, the environment as it was", () => {
  for (const env of [{}, { PION_TOKEN: "" }, { PION_TOKEN: "  \n" }, { PION_TOKEN: "", GIT_CONFIG_COUNT: "1" }]) {
    assert.equal(pionGitAuthEnv(env), env);
  }
});

test("pionGitAuthEnv: a token with no git config: the header as key 0, the token trimmed", () => {
  const env = { PION_TOKEN: " ghs_abc\n", PATH: "/bin" };
  const out = pionGitAuthEnv(env);
  assert.deepEqual(out, {
    PION_TOKEN: " ghs_abc\n", PATH: "/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: PION_GIT_EXTRAHEADER_KEY,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:ghs_abc").toString("base64")}`,
  });
  assert.equal(PION_GIT_EXTRAHEADER_KEY, "http.https://github.com/.extraheader");
  assert.deepEqual(env, { PION_TOKEN: " ghs_abc\n", PATH: "/bin" }, "the given environment is not changed");
  // A count that is no count is none.
  for (const bad of ["", "-1", "x", "1.5"]) {
    const o = pionGitAuthEnv({ PION_TOKEN: "t", GIT_CONFIG_COUNT: bad });
    assert.equal(o.GIT_CONFIG_COUNT, "1", `GIT_CONFIG_COUNT=${JSON.stringify(bad)}`);
    assert.equal(o.GIT_CONFIG_KEY_0, PION_GIT_EXTRAHEADER_KEY);
  }
});

test("pionGitAuthEnv: after git config already set, appended, never written over", () => {
  const env = { PION_TOKEN: "t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
  assert.deepEqual(pionGitAuthEnv(env), {
    ...env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: PION_GIT_EXTRAHEADER_KEY,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from("x-access-token:t").toString("base64")}`,
  });
});

test("pionGitAuthEnv: a github.com header already set is kept, never sent twice", () => {
  const env = {
    PION_TOKEN: "t", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: PION_GIT_EXTRAHEADER_KEY, GIT_CONFIG_VALUE_1: "Authorization: Basic b3RoZXI=",
  };
  assert.equal(pionGitAuthEnv(env), env);
});

test("pionGitAuthEnv: given to the Pion builders' build scripts alone, never to Cargo's", () => {
  const src = readFileSync(join(root, "scripts/native.ts"), "utf8");
  const calls = [...src.matchAll(/run\("bash", \[join\(ROOT, "([^"]+)"\)[^\n]*\{ env: pionGitAuthEnv\(env\) \}\);/g)].map((m) => m[1]);
  assert.deepEqual(calls.sort(), [
    "pion/cli/scripts/build.sh", "pion/station-host/scripts/build.sh", "pion/station-test-harness/build.sh",
    "pion/station/scripts/build.sh",
  ]);
  assert.equal(src.match(/pionGitAuthEnv\(/g)!.length, 5, "the definition and the four Pion builders' calls");
});

test("rustEnv: Cargo and its build.rs never get PION_TOKEN, whatever else the process has", () => {
  const had = Object.hasOwn(process.env, "PION_TOKEN");
  const before = process.env.PION_TOKEN;
  try {
    process.env.PION_TOKEN = "ghs_secret";
    const env = rustEnv({ CARGO_TARGET_DIR: "/tmp/t" });
    assert.equal("PION_TOKEN" in env, false);
    assert.equal(env.CARGO_TARGET_DIR, "/tmp/t");
    assert.equal(env.CARGO_INCREMENTAL, "0");
    assert.equal(process.env.PION_TOKEN, "ghs_secret", "the process keeps its own");
  } finally {
    if (had) process.env.PION_TOKEN = before;
    else delete process.env.PION_TOKEN;
  }
});
