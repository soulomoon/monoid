import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

const workflow = readFileSync(".github/workflows/pion-station-main.yml", "utf8");
const helper = "pion/station-host/tests/ci-tap-suites.mjs";
const suites: Record<string, { files: string[]; pass: number; skipped?: number; namePattern?: string; skipPattern?: string }> =
  JSON.parse(readFileSync("pion/station-host/tests/ci-tap-suites.json", "utf8"));
const engines = Object.keys(suites).filter(name => name.startsWith("engines:"));
const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
const e2e = jobs.slice(jobs.indexOf("\n  station-host-e2e:"), jobs.indexOf("\n  station-host-token:"));
const shell = workflow.match(/^  TAP_SUITES: \|\n([\s\S]*?)\njobs:/m)![1]!.replace(/^    /gm, "");

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "station-suites-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runShell(cwd: string, temp: string, script: string, ...args: string[]) {
  return spawnSync("bash", ["-euo", "pipefail", "-c", 'source /dev/stdin <<< "$TAP_SUITES"\n' + script, "test", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: temp, TAP_SUITES: shell },
  });
}

test("the workflow uses the checked-out suites and keeps all non-blackbox shards disjoint", t => {
  assert.doesNotMatch(workflow, /grep -Fx\s+['"]?(?:# pass )?\d/);
  assert.doesNotMatch(e2e, /^\s*(?:pass|files):|matrix\.(?:pass|files)/m);
  const shards = [...e2e.matchAll(/- shard: (\S+)/g)].map(m => m[1]!);
  assert.deepEqual(shards, ["faults-0", "faults-1", "moves-0", "moves-1", "blackbox-0", "blackbox-1", "blackbox-2"]);
  const names = shards.filter(s => !s.startsWith("blackbox-")).map(s => "e2e:" + s);
  const files = names.flatMap(name => suites[name]!.files);
  for (const name of names) assert.ok(suites[name]!.files.length > 0, name);
  assert.equal(new Set(files).size, files.length);
  // Old heads use their own frozen file lists. Each shard must still find a file.
  const legacy = scratch(t);
  for (const path of ["pion/station-host/tests/e2e", "station/test"]) {
    mkdirSync(join(legacy, dirname(path)), { recursive: true });
    symlinkSync(resolve(path), join(legacy, path), "dir");
  }
  for (const name of names) {
    const original = runShell(legacy, legacy, 'load_suite "$1"; printf "%s\\n" "${suite_args[@]}"', name);
    assert.equal(original.status, 0, original.stderr);
    assert.match(original.stdout, /\.test\.ts$/m);
  }
  assert.match(e2e, /load_suite "e2e:\$SHARD"[\s\S]*?rescue\.test\.ts[\s\S]*?acquire-pipeline-natives\.sh/);
  assert.match(e2e, /verify_suite "e2e:\$SHARD"/);
  const direct = (command: string) => [...jobs.matchAll(new RegExp(command + " ([\\w-]+:[\\w-]+)", "g"))].map(m => m[1]!).sort();
  const loaded = direct("load_suite");
  assert.deepEqual(loaded, direct("verify_suite"));
  const selection = jobs.match(/(if \[ -f "\$helper" \]; then\s+engines=\(\)[\s\S]*?)\n          pids=\(\)/)![1]!;
  assert.match(selection, /node "\$helper" list engines: >/);
  const enumerate = selection + '\nprintf "%s\\n" "${engines[@]}"';
  const current = runShell(".", legacy, enumerate);
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(current.stdout.trim().split("\n"), engines);
  const frozen = runShell(legacy, legacy, enumerate);
  assert.equal(frozen.status, 0, frozen.stderr);
  assert.equal(new Set(frozen.stdout.trim().split("\n")).size, 14);
  assert.deepEqual([...names, ...loaded, ...engines].sort(), Object.keys(suites).sort());
  for (const [name, suite] of Object.entries(suites)) {
    assert.ok(suite.files.length > 0 && suite.pass > 0, name);
    for (const file of suite.files) assert.ok(existsSync(file), file);
  }
});

test("the CLI and Bash preserve each file and filter as one argument", t => {
  const dir = scratch(t);
  const cli = (...args: string[]) => execFileSync(process.execPath, [helper, ...args], { encoding: "utf8" });
  for (const name of [engines.find(key => suites[key]!.namePattern) ?? engines[0]!, "e2e:faults-1"]) {
    const { files, namePattern, skipPattern } = suites[name]!;
    const args = [];
    if (namePattern) args.push(`--test-name-pattern=${namePattern}`);
    if (skipPattern) args.push(`--test-skip-pattern=${skipPattern}`);
    const expected = [...args, ...files].join("\0") + "\0";
    assert.equal(cli("files", name), files.join("\0") + "\0");
    assert.equal(cli("node-args", name), expected);
    const result = runShell(".", dir, 'load_suite "$1"; printf "%s\\0" "${suite_args[@]}"', name);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  }
  for (const prefix of ["engines:", "engines:stall-"]) {
    const names = Object.keys(suites).filter(key => key.startsWith(prefix));
    if (names.length) assert.equal(cli("list", prefix), names.join("\n") + "\n");
  }
  assert.notEqual(runShell(".", dir, "load_suite unknown").status, 0);
});

function verify(dir: string, name: string, output: string, ok: boolean) {
  const file = join(dir, "output");
  writeFileSync(file, output);
  const result = spawnSync(process.execPath, [helper, "verify", name, file], { encoding: "utf8" });
  assert.equal(result.status, ok ? 0 : 1, result.stderr || output);
  if (!ok) assert.ok(result.stderr.includes(name), result.stderr);
}

test("real Node TAP counts selected cases and explicit skips, including logs after the summary", t => {
  const dir = scratch(t);
  const file = join(dir, "cases.mjs");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  function tap(count: number, skipped: number) {
    writeFileSync(file, `import test from 'node:test';
      for (let i = 0; i < ${count}; i++) test('Node → Pion ' + i, () => {});
      test('unrelated', () => {});
      test('Node → Pion ignored', () => {});
      for (let i = 0; i < ${skipped}; i++) test.skip('Node → Pion skipped ' + i, () => {});`);
    return execFileSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=Node → Pion",
      "--test-skip-pattern=ignored", file], { encoding: "utf8", env });
  }
  for (const name of [engines[0]!, "station-host:host", "station-host:live-peers"]) {
    const { pass, skipped = 0 } = suites[name]!;
    const selected = tap(pass, skipped);
    assert.ok(selected.includes(`# tests ${pass + skipped}\n`));
    assert.ok(selected.includes(`# skipped ${skipped}\n`));
    const tail = name === "station-host:host" ? "host_vault/tests admin-cli passed\n" : "";
    verify(dir, name, selected + tail, true);
    if (suites[name]!.skipped !== undefined) verify(dir, name, tap(pass, skipped + 1), false);
  }
});

function summary(pass: number, skipped = 0) {
  return `# tests ${pass + skipped}\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
}

test("the last counts must be complete, consistent and match the suite", t => {
  const dir = scratch(t);
  const name = engines.find(key => suites[key]!.skipped !== undefined) ?? "station-host:host";
  const { pass, skipped = 0 } = suites[name]!;
  const good = summary(pass, skipped);
  const truncated = `# tests ${pass + skipped}\n# pass ${pass}\n`;
  verify(dir, name, summary(pass + 1, skipped) + good, true);
  for (const bad of [
    summary(pass + 1, skipped), summary(pass - 1, skipped), summary(pass, skipped + 1),
    good + truncated, good + "# tests incomplete\n", good.replace(`# tests ${pass + skipped}`, `# tests ${pass + skipped + 1}`),
    good + "# fail 1\n", good + "# cancelled 1\n", good + "# todo 1\n",
    ...good.trimEnd().split("\n").map(line => good.replace(line, "")),
  ]) verify(dir, name, bad, false);
  verify(dir, "unknown", good, false);
  const token = "token:claude-token";
  const count = suites[token]!.pass;
  const lines = "PASS check\n".repeat(count);
  verify(dir, token, lines + "log PASS ignored\nlog FAIL ignored\n", true);
  verify(dir, token, lines + "FAIL check\n", false);
  verify(dir, token, "PASS check\n".repeat(count - 1), false);
  verify(dir, token, "PASS check\n".repeat(count + 1), false);
});

test("old heads use existing files and require a nonempty, consistent run", t => {
  const dir = scratch(t);
  const file = "pion/station-host/tests/e2e/rescue.test.ts";
  const load = () => runShell(dir, dir, 'load_suite e2e:faults-1; printf "%s\\n" "${suite_args[@]}"');
  assert.notEqual(load().status, 0);
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), "");
  const result = load();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `--test-skip-pattern=Comma.s socket refused\n${file}\n`);
  function check(name: string, output: string, ok: boolean) {
    writeFileSync(join(dir, "log"), output);
    const run = runShell(dir, dir, 'verify_suite "$1" log', name);
    assert.equal(run.status, ok ? 0 : 1, run.stderr || output);
  }
  const old = summary(35);
  check("token:workspaces", old, true);
  check("token:workspaces", old + "# tests 1\n# pass 1\n", false);
  check("token:workspaces", old + "# tests incomplete\n", false);
  for (const bad of [summary(0), summary(35, 1), old + "# pass 34\n", old + "# fail 1\n", old + "# todo 1\n",
    old + "# cancelled 1\n", old.replace("# skipped 0", "")]) check("token:workspaces", bad, false);
  check("station-host:live-peers", summary(26, 1), true);
  check("station-host:live-peers", summary(26, 2), false);
  check("engines:turns", summary(3, 4), true);
  check("engines:turns", summary(0, 4), false);
  check("token:claude-token", "PASS old\n", true);
  check("token:claude-token", "PASS old\nFAIL old\n", false);
  check("token:claude-token", "", false);
});
