import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { key } from "../scripts/native.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function makeBundleSandbox(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "station-pion-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (rel: string, content = "fixture") => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return abs;
  };
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "scripts/station-bundle.sh"), join(root, "scripts/station-bundle.sh"));
  for (const rel of [
    "bin/stillfail",
    "bin/stillfail.cmd",
    "bin/stillfail.ps1",
    ".node-version",
    "natives/stillfail-station",
    "natives/stillfail-station-w.exe",
    "natives/mesh.node",
    "natives/stillfail-runner",
    "natives/stillfail-rescue",
    "natives/stillfail-rescue.exe",
    "natives/stillfail-screen.exe",
    "natives/stillfail-screen-linux",
    "natives/agent-desktop.exe",
    "natives/ghostty-vt.dll",
    "natives/stillfail-pion",
    "natives/stillfail-pion.exe",
    "natives/stillfail-cli",
    "natives/stillfail-cli.exe",
    "natives/still.fail Helper.app/Contents/MacOS/helper",
    "station/dist/pion-rules/rules.wasm",
    "station/dist/main.js",
  ]) {
    file(rel);
  }
  const fakeStationPionUnix = file("natives/stillfail-station-pion", "orig-station-pion-unix");
  const fakeStationPionWin = file("natives/stillfail-station-pion.exe", "orig-station-pion-win32");
  file("natives/mar", "orig-mar");

  // Mock `node` honoring STILLFAIL_STATION_PION for `native.ts file station-pion <target>`.
  file(
    "mock-bin/node",
    `#!/bin/sh
set -eu
case "$1" in
  */native.ts)
    [ "$2" != check-win ] || exit 0
    case "$3" in
      launcher) name=stillfail-station ;;
      mesh) name=mesh.node ;;
      runner) name=stillfail-runner ;;
      rescue) name=stillfail-rescue; case "$4" in win32-*) name=stillfail-rescue.exe ;; esac ;;
      helper) name='still.fail Helper.app' ;;
      pion-reader) name=stillfail-pion; case "$4" in win32-*) name=stillfail-pion.exe ;; esac ;;
      cli) name=stillfail-cli; case "$4" in win32-*) name=stillfail-cli.exe ;; esac ;;
      mar) name=mar ;;
      station-pion)
        if [ -n "\${STILLFAIL_STATION_PION:-}" ]; then
          printf '%s\\n' "$STILLFAIL_STATION_PION"
          exit 0
        fi
        name=stillfail-station-pion
        case "$4" in win32-*) name=stillfail-station-pion.exe ;; esac
        ;;
      screen) name=stillfail-screen.exe ;;
      screen-linux) name=stillfail-screen-linux ;;
      agent-desktop) name=agent-desktop.exe ;;
      *) exit 1 ;;
    esac
    printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name"
    ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`,
  );
  file("mock-bin/git", `#!/bin/sh\nprintf '123\\n'\n`);
  chmodSync(join(root, "mock-bin/node"), 0o755);
  chmodSync(join(root, "mock-bin/git"), 0o755);
  return { root, file, fakeStationPionUnix, fakeStationPionWin };
}

test("station-bundle.sh bundles stillfail-station-pion for every platform including Windows' .exe", { skip: process.platform === "win32" }, (t) => {
  const { root, fakeStationPionUnix, fakeStationPionWin } = makeBundleSandbox(t);
  for (const platform of ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"] as const) {
    const out = join(root, `out-${platform}`);
    const isWin = platform.startsWith("win32-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BUNDLE_TEST_ROOT: root,
      STILLFAIL_STATION_BUILT: "1",
      STILLFAIL_STATION_PION: isWin ? fakeStationPionWin : fakeStationPionUnix,
      PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`,
    };
    delete env.STILLFAIL_SIGN_STATION;
    execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), out, platform], { env });
    const bundled = join(out, "stillfail/station", isWin ? "stillfail-station-pion.exe" : "stillfail-station-pion");
    assert.ok(existsSync(bundled), `${platform}: expected ${bundled}`);
    assert.equal(readFileSync(bundled, "utf8"), isWin ? "orig-station-pion-win32" : "orig-station-pion-unix", `${platform}: bytes`);
    const bundledRescue = join(out, "stillfail/rescue", isWin ? "stillfail-rescue.exe" : "stillfail-rescue");
    assert.ok(existsSync(bundledRescue), `${platform}: expected ${bundledRescue}`);
    const bundledMar = join(out, "stillfail/station/mar");
    if (isWin) {
      assert.equal(existsSync(bundledMar), false, `${platform}: unexpected ${bundledMar}`);
    } else {
      assert.ok(existsSync(bundledMar), `${platform}: expected ${bundledMar}`);
      assert.equal(readFileSync(bundledMar, "utf8"), "orig-mar", `${platform}: mar bytes`);
    }
  }
});

test("station-bundle.sh signs stillfail-station-pion with fail.still.station-pion on darwin-arm64 and restores ad-hoc binary on signing failure", { skip: process.platform === "win32" }, (t) => {
  const { root, file, fakeStationPionUnix } = makeBundleSandbox(t);
  const signLog = join(root, "sign-args.txt");

  // 1. Successful signing: verify exact file + identifier pair passed to .github/sign-station.sh.
  file(
    ".github/sign-station.sh",
    `#!/bin/sh
set -eu
: > "${signLog}"
while [ $# -ge 2 ]; do
  printf '%s|%s\\n' "$1" "$2" >> "${signLog}"
  shift 2
done
`,
  );
  const outOk = join(root, "out-signed");
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    BUNDLE_TEST_ROOT: root,
    STILLFAIL_STATION_BUILT: "1",
    STILLFAIL_STATION_PION: fakeStationPionUnix,
    STILLFAIL_SIGN_STATION: "1",
    PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}`,
  };
  execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), outOk, "darwin-arm64"], { env: baseEnv });
  const pairs = readFileSync(signLog, "utf8").trim().split("\n");
  const expectedTarget = `${join(outOk, "stillfail/station/stillfail-station-pion")}|fail.still.station-pion`;
  assert.ok(pairs.includes(expectedTarget), `expected ${expectedTarget} in sign-station.sh args:\n${pairs.join("\n")}`);
  const expectedRescue = `${join(outOk, "stillfail/rescue/stillfail-rescue")}|fail.still.rescue`;
  assert.ok(pairs.includes(expectedRescue), `expected ${expectedRescue} in sign-station.sh args:\n${pairs.join("\n")}`);
  const expectedMar = `${join(outOk, "stillfail/station/mar")}|fail.still.mar`;
  assert.ok(pairs.includes(expectedMar), `expected ${expectedMar} in sign-station.sh args:\n${pairs.join("\n")}`);

  // 2. Failed signing after mutating the target binary: fallback branch must re-copy the original ad-hoc binary.
  file(
    ".github/sign-station.sh",
    `#!/bin/sh
set -eu
while [ $# -ge 2 ]; do
  if [ "$2" = "fail.still.station-pion" ] || [ "$2" = "fail.still.mar" ]; then
    printf 'corrupted-partial-signature' > "$1"
  fi
  shift 2
done
exit 1
`,
  );
  const outFail = join(root, "out-fallback");
  execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), outFail, "darwin-arm64"], { env: baseEnv });
  assert.equal(
    readFileSync(join(outFail, "stillfail/station/stillfail-station-pion"), "utf8"),
    "orig-station-pion-unix",
    "signing failure fallback must restore original station-pion binary",
  );
  assert.equal(
    readFileSync(join(outFail, "stillfail/station/mar"), "utf8"),
    "orig-mar",
    "signing failure fallback must restore original mar binary",
  );
});

// What a change is held to: the parts' keys at the commit it branched from main (`git merge-base origin/main HEAD`),
// never main's head now. Main moves on: a change there that means to change a key (#11550 keyed pion/base's manifest)
// would else fail every branch behind it for what it did not do. On main itself (HEAD is main's, or behind it) there
// is nothing to hold: each change met this in its pull request. Null where HEAD has nothing of its own beyond main.
// (git asked with none of the GIT_* a hook or worktree caller sets, so it reads the repository at cwd alone)
const ownGit = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
function keyBase(cwd: string): string | null {
  const git = (...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8", env: ownGit() });
  const main = git("rev-parse", "--verify", "--quiet", "origin/main^{commit}");
  assert.equal(main.status, 0, "no origin/main here: fetch main's history (bash scripts/git-history.sh main)");
  const base = git("merge-base", "origin/main", "HEAD");
  assert.equal(base.status, 0, `no merge base of origin/main and HEAD here (a shallow checkout?): fetch main's history (bash scripts/git-history.sh main): ${base.stderr}`);
  const head = git("rev-parse", "HEAD").stdout.trim();
  return base.stdout.trim() === head ? null : base.stdout.trim();
}

/** A copy of `script` (native.ts's text) that keys this checkout's files, written into `dir`. */
function keying(dir: string, name: string, script: string): string {
  const patched = script.replace('const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");', `const ROOT = ${JSON.stringify(repoRoot)};`);
  assert.notEqual(patched, script, "expected ROOT's declaration in scripts/native.ts");
  const path = join(dir, name);
  writeFileSync(path, patched);
  return path;
}
const keyBy = (script: string, part: string, target: string) => execFileSync(process.execPath, [script, "key", part, target], { cwd: repoRoot, encoding: "utf8" }).trim();

// The station's parts, readers and shells of every target (Windows on ARM64's station parts are new targets beside
// them, the keys of those before stay theirs). station-pion is the station host on every platform, its own inputs and
// recipe; not the engine's (its sources moved to client/hermes-host/engine with apps/mbui, its key changed once there).
// A change that means to change one of these keys says so here, by what it brings in that its base lacks (the base's
// text without it, the head's with it), and holds the key to that one difference.
const STATION = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
const KEYED: [string, string][] = [
  ...["launcher", "mesh", "runner", "rescue", "pion-reader"].flatMap((p) => STATION.map((t): [string, string] => [p, t])),
  ["screen", "win32-x64"], ["agent-desktop", "win32-x64"], ["agent-desktop", "darwin-arm64"],
  ["shell-station", "linux-x64"], ["shell-station", "linux-arm64"], ["shell-station", "win32-x64"],
  ["shell", "win32-x64"], ["shell", "win32-arm64"],
  ["ghostty-vt", "win32-x64"], ["ghostty-vt", "win32-arm64"],
  ["shell-apple", "darwin-arm64"], ["shell-apple", "ios-arm64"], ["shell-apple", "ios-sim-arm64"],
];

test("existing targets' cache keys remain byte-for-byte identical to those at the change's merge base with main", (t) => {
  const base = keyBase(repoRoot);
  if (base === null) {
    t.skip("HEAD has no commit of its own beyond main's: each change met this in its pull request");
    return;
  }
  const show = spawnSync("git", ["show", `${base}:scripts/native.ts`], { cwd: repoRoot, encoding: "utf8", env: ownGit() });
  assert.equal(show.status, 0, `scripts/native.ts at the merge base ${base}: ${show.stderr}`);
  const tmp = mkdtempSync(join(tmpdir(), "native-base-keys-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const baseScript = keying(tmp, "native-base.ts", show.stdout);
  // (the reader serves the usage summary pion/rules' usage_summary computes: where the merge base does not key it by that
  // package, its key is the base's inputs with that package added, every other input and its recipe the base's)
  const SUMMARY = [
    "pion/rules/packages/usage_summary",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/*_test.pion",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/AGENTS.md",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/CLAUDE.md",
    ":(exclude,glob)pion/rules/packages/usage_summary/**/README.md",
  ].map((line) => `  ${JSON.stringify(line)},\n`).join("");
  let readerScript = baseScript;
  if (!show.stdout.includes('"pion/rules/packages/usage_summary"')) {
    const list = /const PION_READER_INPUTS = \[\n[\s\S]*?\n\];/.exec(show.stdout)?.[0];
    assert.ok(list?.includes('  "pion/station/packages",\n'), "the merge base's PION_READER_INPUTS lists pion/station/packages");
    readerScript = keying(tmp, "native-base-reader.ts", show.stdout.replace(list!, list!.replace('  "pion/station/packages",\n', '  "pion/station/packages",\n' + SUMMARY)));
  }
  for (const [part, target] of KEYED) {
    const script = part === "pion-reader" ? readerScript : baseScript;
    assert.equal(key(part, target as never), keyBy(script, part, target), `${part}:${target} cache key changed from the merge base ${base.slice(0, 10)}`);
  }
});

test("the keys are held to the merge base, not main's head: main keying anew fails no branch behind it; a branch keying anew fails", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "native-base-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  // A repository whose main changed native.ts's keying after a branch left it, the branch touching other files alone.
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", ...a], { cwd: repo, encoding: "utf8", env: ownGit() }).trim();
  const current = readFileSync(join(repoRoot, "scripts/native.ts"), "utf8");
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "scripts/native.ts"), current);
  git("add", "-A"); git("commit", "-qm", "base");
  const baseCommit = git("rev-parse", "HEAD");
  git("checkout", "-qb", "branch");
  writeFileSync(join(repo, "other.txt"), "the branch's own change\n");
  git("add", "-A"); git("commit", "-qm", "branch");
  git("checkout", "-q", "main");
  const rekeyed = current.replace('  "pion/base/packages/base_codec",\n', '  "pion/base/packages/base_codec",\n  "pion/base/AGENTS.md",\n');
  assert.notEqual(rekeyed, current);
  writeFileSync(join(repo, "scripts/native.ts"), rekeyed);
  git("commit", "-qam", "main keys the reader anew");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-q", "branch");
  // The branch is held to the base it left from, whose native.ts is its own: no key differs.
  assert.equal(keyBase(repo), baseCommit);
  const branchScript = keying(tmp, "native-branch.ts", git("show", `${baseCommit}:scripts/native.ts`));
  const mainScript = keying(tmp, "native-main.ts", git("show", "origin/main:scripts/native.ts"));
  assert.equal(keyBy(branchScript, "pion-reader", "linux-x64"), key("pion-reader", "linux-x64"));
  // (held to main's head, as before, it would have failed for what main did)
  assert.notEqual(keyBy(mainScript, "pion-reader", "linux-x64"), key("pion-reader", "linux-x64"));
  // A branch that keys an existing part anew differs from its base, and fails.
  assert.notEqual(keyBy(keying(tmp, "native-rekeyed.ts", rekeyed), "pion-reader", "linux-x64"), keyBy(branchScript, "pion-reader", "linux-x64"));
  // On main (HEAD main's own), nothing is held.
  git("checkout", "-q", "main");
  assert.equal(keyBase(repo), null);
});

test("a change to scripts/native.ts alone runs the key check, the root's tests or not", () => {
  // scripts/check.sh runs the root's tests (this file among them) only for changes to test/, client/, web/src/core/ or
  // package.json: a change to native.ts alone reaches this check through its own step.
  const check = readFileSync(join(repoRoot, "scripts/check.sh"), "utf8");
  const line = check.split("\n").findIndex((l) => /step .*node --test test\/station-pion-bundle\.test\.ts/.test(l));
  assert.ok(line > 0, "scripts/check.sh has a step running test/station-pion-bundle.test.ts");
  const gate = /touches '([^']+)'/.exec(check.split("\n")[line - 1] ?? "")?.[1];
  assert.ok(gate, "its step is gated by touches '<paths>' on the line before");
  for (const f of ["scripts/native.ts", "test/station-pion-bundle.test.ts"]) assert.match(f, new RegExp(gate!), `${f} selects it`);
  assert.doesNotMatch("scripts/plan.sh", new RegExp(gate!));
});
