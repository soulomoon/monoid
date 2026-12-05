import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  defaults, inputsByGit, inputsIn, inputsOf, key, missingWanted, pair, partNames, pathspec, targetsOf, tree,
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
    "BRANCH_WIN_READER",
  ]);
  assert.deepEqual(BRANCH.BRANCH_MAC_READER, ["pion-reader:darwin-arm64"]);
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
  touch "$3/${assetName}"
  exit 0
fi
exec "${realNode}" "$@"
`);
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) echo "999999" ;;
    *actions/runs/999999/jobs*)
      n=$(cat "${tickFile}")
      n=$((n + 1))
      echo "$n" > "${tickFile}"
      if [ "$n" -eq 1 ]; then echo "queued "; else echo "in_progress "; fi
      ;;
    *actions/runs/999999/artifacts*)
      echo "natives-linux-x64-shell-deadbeef"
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
      GITHUB_REF: "refs/heads/feat/test",
      GITHUB_SHA: "deadbeef",
      GH_TOKEN: "test-token",
      ACQUIRE_POLL_SLEEP: "0",
    },
  });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(readFileSync(githubEnv, "utf8").trim(), `STILLFAIL_NATIVE_INBOX=${inbox}/natives`);
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  // First tick was queued -> /artifacts must NOT be polled until tick 2 (in_progress).
  assert.equal(log.filter((l) => l.includes("/jobs")).length, 2, log.join("\n"));
  assert.equal(log.filter((l) => l.includes("/artifacts")).length, 1, log.join("\n"));
});

test("wait-shell.sh fails fast on main/PR when pipeline is queued or any watched target failed, and hands off cleanly when all remaining builders are in_progress", { skip: process.platform === "win32" }, (t) => {
  const runWait = (opts: {
    ref: string;
    specs: string[];
    missingTicks: string[][];
    pipeRun: string;
    pipeJobs: string;
    mnRun?: string;
    mnJobs?: string;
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
    const realNode = process.execPath;
    const realDate = execFileSync("which", ["date"], { encoding: "utf8" }).trim();
    const realSleep = execFileSync("which", ["sleep"], { encoding: "utf8" }).trim();
    const epochs = opts.sleepEpochs ?? [1000, 1015];
    writeFileSync(join(bin, "date"), `#!/usr/bin/env bash
if [ "$1" = "+%s" ]; then
  n=$(cat "${stepFile}")
  "${realNode}" -e 'const arr = JSON.parse(process.argv[1]); const i = Math.min(Number(process.argv[2]), arr.length - 1); console.log(arr[i]);' '${JSON.stringify(epochs)}' "$n"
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
  n=$(cat "${tickFile}")
  echo $((n + 1)) > "${tickFile}"
  "${realNode}" -e 'const ticks = JSON.parse(process.argv[1]); const i = Math.min(Number(process.argv[2]), ticks.length - 1); for (const s of ticks[i]) console.log(s);' '${JSON.stringify(opts.missingTicks)}' "$n"
  exit 0
fi
exec "${realNode}" "$@"
`);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${calls}"
if [ "$1" = "api" ]; then
  case "$2" in
    *pipeline.yml/runs*) printf '%s\\n' '${opts.pipeRun}' ;;
    *main-natives-linux.yml/runs*) printf '%s\\n' '${opts.mnRun ?? ""}' ;;
    *actions/runs/100/jobs*) printf '%s\\n' '${opts.pipeJobs}' ;;
    *actions/runs/200/jobs*) printf '%s\\n' '${opts.mnJobs ?? "{}"}' ;;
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
    const res = spawnSync("bash", [join(root, "scripts/wait-shell.sh"), ...opts.specs], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        JOB_END: String(opts.jobEnd ?? 1025),
        GITHUB_REPOSITORY: "AFK-surf/monoid",
        GITHUB_REF: opts.ref,
        GITHUB_SHA: "deadbeef",
        GH_TOKEN: "test-token",
        WAIT_SHELL_POLL_SLEEP: "3",
        WAIT_SHELL_NO_RUN_GRACE: "0",
        WAIT_SHELL_RESERVE: "16",
      },
    });
    const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    return { res, log };
  };

  // 1. Main with pipeline queued (no jobs started) and no main-natives-linux active -> fail fast (exit 1).
  const queuedMain = runWait({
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
  assert.ok(queuedMain.log.some((l) => l.includes("pipeline.yml/runs")), queuedMain.log.join("\n"));

  // 2. Main with pipeline queued, but main-natives-linux publish job in_progress -> clean handoff (exit 0).
  const activeMn = runWait({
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

  // 3. Main with pipeline superseded/cancelled while main-natives-linux publishes on tick 2 -> exits 0.
  const publishedByMn = runWait({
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

  // 4. Main with pipeline cancelled, mesh:linux-x64 failed & still missing, and ONLY arm64 shell in_progress -> fail fast (exit 1).
  const partialFailMain = runWait({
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

  // 5. Main with pipeline cancelled, mesh job failed BUT re-check confirms mesh is already published,
  // while remaining arm64 shell is in_progress in main-natives-linux -> clean handoff (exit 0).
  const deadAlreadyPublishedMain = runWait({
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

  // 6. PR branch with queued natives-build skips /artifacts and fails fast at deadline.
  const queuedPr = runWait({
    ref: "refs/heads/feat/test",
    specs: ["shell-station:linux-x64"],
    missingTicks: [["shell-station:linux-x64"]],
    pipeRun: "100 in_progress ",
    pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"queued","conclusion":null}]}',
    sleepEpochs: [1000, 1015],
  });
  assert.equal(queuedPr.res.status, 1, queuedPr.res.stdout + queuedPr.res.stderr);
  assert.equal(queuedPr.log.filter((l) => l.includes("/artifacts")).length, 0, queuedPr.log.join("\n"));

  // 7. PR branch where x64 failed and arm64 succeeded (mixed) -> fail fast consistently (exit 1).
  const mixedFailedPr = runWait({
    ref: "refs/heads/feat/test",
    specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
    missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
    pipeRun: "100 in_progress ",
    pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"completed","conclusion":"success"}]}',
    sleepEpochs: [1000, 1001],
  });
  assert.equal(mixedFailedPr.res.status, 1, mixedFailedPr.res.stdout + mixedFailedPr.res.stderr);
  assert.match(mixedFailedPr.res.stdout, /shell-station:linux-x64/);

  // 8. PR branch where x64 failed and arm64 is still in_progress -> fail fast consistently (exit 1).
  const mixedRunningPr = runWait({
    ref: "refs/heads/feat/test",
    specs: ["shell-station:linux-x64", "shell-station:linux-arm64"],
    missingTicks: [["shell-station:linux-x64", "shell-station:linux-arm64"]],
    pipeRun: "100 in_progress ",
    pipeJobs: '{"jobs":[{"name":"natives-build (linux-x64 · shell)","status":"completed","conclusion":"failure"},{"name":"natives-build (linux-arm64 · shell)","status":"in_progress","conclusion":null}]}',
    sleepEpochs: [1000, 1015],
  });
  assert.equal(mixedRunningPr.res.status, 1, mixedRunningPr.res.stdout + mixedRunningPr.res.stderr);
  assert.match(mixedRunningPr.res.stdout, /shell-station:linux-x64/);

  // 9. Main where dedicated mesh slot failed while generic natives-build (linux-x64) succeeded -> dedicated slot wins (exit 1).
  const dedicatedSlotWins = runWait({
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

  // 10. Main where mesh was queued and arm64 in_progress on tick 1, then final check at deadline confirms
  // mesh published and only arm64 remains missing -> recomputes against remaining [arm64] and hands off (exit 0).
  const latePartialPublish = runWait({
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

  // 11. PR branch where main publishes the same content key while waiting, causing PR pipeline
  // to skip natives (`completed skipped`) -> re-check confirms published and exits 0.
  const prPublishedWhileWaiting = runWait({
    ref: "refs/heads/feat/test",
    specs: ["shell-station:linux-x64"],
    missingTicks: [["shell-station:linux-x64"], []],
    pipeRun: "100 in_progress ",
    pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
    sleepEpochs: [1000, 1001],
  });
  assert.equal(prPublishedWhileWaiting.res.status, 0, prPublishedWhileWaiting.res.stdout + prPublishedWhileWaiting.res.stderr);
  assert.match(prPublishedWhileWaiting.res.stdout, /settled after/);

  // 12. PR branch where pipeline skips natives AND the target is still missing -> fails fast (exit 1).
  const prSkippedStillMissing = runWait({
    ref: "refs/heads/feat/test",
    specs: ["shell-station:linux-x64"],
    missingTicks: [["shell-station:linux-x64"]],
    pipeRun: "100 in_progress ",
    pipeJobs: '{"jobs":[{"name":"plan","status":"completed","conclusion":"success"},{"name":"natives","status":"completed","conclusion":"skipped"}]}',
    sleepEpochs: [1000, 1001],
  });
  assert.equal(prSkippedStillMissing.res.status, 1, prSkippedStillMissing.res.stdout + prSkippedStillMissing.res.stderr);
  assert.match(prSkippedStillMissing.res.stdout, /shell-station:linux-x64/);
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
  # Tick 0 (initial check) returns immediately; tick 1 (ordinary loop poll) hangs 18 s
  # (longer than outer JOB_END - 5) to prove run_bounded cuts it at JOB_END - 11 and hands off 0.
  if [ "$n" -gt 0 ]; then sleep 18; fi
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
  const jobEnd = Math.floor(Date.now() / 1000) + 21;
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

test("main-natives-linux.yml push paths cover every shell-station and mesh input file", () => {
  const yml = readFileSync(join(root, ".github/workflows/main-natives-linux.yml"), "utf8");
  const pathsBlock = /paths:\n((?:      - .+\n)+)/.exec(yml);
  assert.ok(pathsBlock, "main-natives-linux.yml has on.push.paths");
  const patterns = pathsBlock[1]!.trim().split("\n").map((l) => l.replace(/^\s*-\s*"?([^"]+)"?\s*$/, "$1"));
  const matches = (file: string) => patterns.some((p) => {
    if (p.endsWith("/**")) return file.startsWith(p.slice(0, -2));
    return file === p;
  });
  const inputs = [...new Set(["shell-station", "mesh"].flatMap((part) => inputsByGit(inputsOf(part)).map(([file]) => file)))];
  assert.ok(inputs.length > 50, `${inputs.length} input files`);
  const uncovered = inputs.filter((f) => !matches(f));
  assert.deepEqual(uncovered, [], `main-natives-linux.yml paths missing: ${uncovered.join(", ")}`);
});
