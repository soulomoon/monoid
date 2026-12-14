// scripts/gate-rerun-check.mjs on the attempts of runs as GitHub's API gives them, read from a directory of the test's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, IDLE_S, judge } from "./gate-rerun-check.mjs";

const T0 = Date.parse("2026-11-17T08:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const step = (name, conclusion = "success") => ({ name, conclusion });
const setup = [step("Set up job"), step("Run actions/checkout@v5"), step("Run ./.github/actions/setup-linux")];
function job(id, name, { took = 90, conclusion = "failure", runner = "GitHub Actions 1", steps = [] } = {}) {
  return { id, name, conclusion, runner_name: runner, started_at: at(0), completed_at: at(took), steps };
}

/** Runs the check on attempts [{ run, jobs }, …], the last attempt being this one; logs by job id. */
async function run(attempts, logs = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gate-rerun-"));
  mkdirSync(join(dir, "logs"));
  attempts.forEach((a, i) => writeFileSync(join(dir, `attempt-${i + 1}.json`), JSON.stringify(a)));
  for (const [id, text] of Object.entries(logs)) writeFileSync(join(dir, "logs", `${id}.txt`), text);
  const said = [];
  const ok = await check({ GITHUB_RUN_ATTEMPT: String(attempts.length + 1), GATE_RERUN_FIXTURE_DIR: dir }, { log: (l) => said.push(l) });
  return { ok, said: said.join("\n") };
}
const passed = (name) => job(1, name, { conclusion: "success", steps: [...setup, step("Full check")] });
const gateFailed = job(99, "gate", { took: 5, steps: [step("Set up job"), step("Run echo", "failure")] });

test("the first attempt goes through, nothing read", async () => {
  assert.equal(await check({ GITHUB_RUN_ATTEMPT: "1", GATE_RERUN_FIXTURE_DIR: "/nonexistent" }, { log() {} }), true);
  assert.equal(await check({ GATE_RERUN_FIXTURE_DIR: "/nonexistent" }, { log() {} }), true);
});

test("after the checkout failed: let through", async () => {
  const r = await run([{ run: { conclusion: "failure" }, jobs: [passed("check"), gateFailed, job(2, "check-linux", { took: 40, steps: [step("Set up job"), step("Run actions/checkout@v5", "failure"), step("Full check (ts)", "skipped")] })] }]);
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-linux: let through: only its setting up failed \(Run actions\/checkout@v5\)/);
});

test("after a run cancelled whole, a job no runner took among it: let through", async () => {
  const r = await run([{
    run: { conclusion: "cancelled" },
    jobs: [
      job(2, "check-mac", { conclusion: "cancelled", runner: null, took: 0, steps: [] }),
      job(3, "check-station (0)", { conclusion: "cancelled", took: 130, steps: [...setup, step("Station tests", "cancelled")] }),
      gateFailed,
    ],
  }]);
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-mac: let through: no runner took it/);
  assert.match(r.said, /check-station \(0\): let through: cancelled with its run after 130 s/);
});

test("after Full check (ts) failed: not let through, the attempt, the job and the step said", async () => {
  const r = await run(
    [{ run: { conclusion: "failure" }, jobs: [passed("check"), job(4, "check-linux", { took: 150, steps: [...setup, step("Full check (ts)", "failure")] }), gateFailed] }],
    { 4: "2026-11-17T08:01:00.0000000Z · tests: web … FAILED (40 s)\n2026-11-17T08:01:00.0000000Z ✖ the chat list keeps its order\n##[error]Process completed with exit code 1.\n" },
  );
  assert.equal(r.ok, false);
  assert.match(r.said, /attempt 1: check-linux: Full check \(ts\) failed: · tests: web … FAILED/);
  assert.match(r.said, /never rerun green/);
});

test("after a job ran its time out, cut or cancelled at 295 s: not let through", async () => {
  for (const [name, conclusion] of [["app build", "cancelled"], ["check-station (2)", "failure"], ["check", "timed_out"]]) {
    const r = await run([{ run: { conclusion: conclusion === "cancelled" ? "cancelled" : "failure" }, jobs: [job(5, name, { took: 295, conclusion, steps: [...setup, step("Build", "cancelled")] }), gateFailed] }]);
    assert.equal(r.ok, false, name);
    assert.match(r.said, new RegExp(`${name.replace(/[()]/g, "\\$&")}: NOT let through: ran its time out \\(295 s\\)`));
  }
});

test("after a step failed on github.com's 504: let through; with a limit reached or a test failed in its log beside it: not", async () => {
  const jobs = [job(6, "check-core (1)", { took: 70, steps: [...setup, step("Core tests", "failure")] }), gateFailed];
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "fetching https://github.com/AFK-surf/monoid/releases/download/native-artifacts/x.zst\ncurl: (22) The requested URL returned error: 504 Gateway Time-out\n##[error]Process completed with exit code 22.\n" });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-core \(1\): let through: Core tests failed for GitHub's or the network's sake: .*504 Gateway Time-out/);
  const reset = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "Error: connect ETIMEDOUT 140.82.112.4:443 (github.com)\n" });
  assert.equal(reset.ok, true, reset.said);
  const node = await run([{ run: { conclusion: "failure" }, jobs }], { 6: "read ECONNRESET from nodejs.org\n" });
  assert.equal(node.ok, true, node.said);
  for (const also of ["scripts/with-timeout.sh: not done after 245 s\n", "exit code 124\n", "[stillfail] test foo failed\n", "AssertionError [ERR_ASSERTION]: 1 !== 2\n", "test/x.test.ts: left running after its tests (ended now):\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 6: `504 Gateway Time-out\n${also}` });
    assert.equal(r.ok, false, also);
  }
});

test("after a step failed and its log says nothing of GitHub's, or is gone: not let through", async () => {
  const jobs = [job(7, "bundle", { took: 60, steps: [...setup, step("Bundle", "failure")] }), gateFailed];
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 7: "something else went wrong\n" })).ok, false);
  const gone = await run([{ run: { conclusion: "failure" }, jobs }]);
  assert.equal(gone.ok, false);
  assert.match(gone.said, /its log cannot be read/);
});

test("the runner shut down under a job before its time: let through; every attempt before is judged", async () => {
  const shut = { run: { conclusion: "failure" }, jobs: [job(8, "natives", { took: 100, steps: [...setup, step("Get or build the native parts", "failure")] })] };
  const logs = { 8: "##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped.\n", 9: "· tests: station 2/6 … FAILED (12 s)\n" };
  assert.equal((await run([shut], logs)).ok, true);
  const second = { run: { conclusion: "failure" }, jobs: [job(9, "check-station (2)", { took: 100, steps: [...setup, step("Station tests", "failure")] })] };
  const r = await run([shut, second], logs);
  assert.equal(r.ok, false);
  assert.match(r.said, /attempt 2: check-station \(2\): NOT let through/);
});

test("a 504 under scripts/check.sh's own FAILED line: let through; beside what is the change's for certain: not", async () => {
  const jobs = [job(10, "check-linux", { took: 80, steps: [...setup, step("Full check (ts)", "failure")] }), gateFailed];
  const curl = "curl: (22) The requested URL returned error: 504 Gateway Time-out\n";
  const summary = "· Full check … FAILED (12 s)\n";
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 10: curl + summary });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-linux: let through: .*504 Gateway Time-out/);
  for (const also of ["AssertionError: expected 1\n", "##[error]Process completed with exit code 124.\n", "[stillfail] test foo failed\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 10: curl + also + summary });
    assert.equal(r.ok, false, also);
    assert.match(r.said, /check-linux: NOT let through/);
  }
  // (a check's FAILED with nothing of GitHub's beside it stays the change's)
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 10: summary })).ok, false);
});

test("a self-hosted Mac's disk too full: stopped in setup-mac, let through; out of space in its own build: not", async () => {
  const mac = [step("Set up job"), step("Run actions/checkout@v5")];
  const floor = await run(
    [{ run: { conclusion: "failure" }, jobs: [job(12, "station-host-macos-build", { took: 25, runner: "mini1", steps: [...mac, step("Run ./.github/actions/setup-mac", "failure"), step("Build", "skipped")] }), gateFailed] }],
    { 12: "##[error]runner disk low on mini1: 2.0 GiB free < 10 GiB after upkeep. The job stops before it builds\n" },
  );
  assert.equal(floor.ok, true, floor.said);
  assert.match(floor.said, /station-host-macos-build: let through: only its setting up failed \(Run \.\/\.github\/actions\/setup-mac\)/);
  const late = await run(
    [{ run: { conclusion: "failure" }, jobs: [job(13, "station-host-macos-build", { took: 120, runner: "mini1", steps: [...mac, step("Run ./.github/actions/setup-mac"), step("Build", "failure")] }), gateFailed] }],
    { 13: "ld: write() failed, errno=28\nar: libhost.a: No space left on device\n##[error]Process completed with exit code 1.\n" },
  );
  assert.equal(late.ok, false, late.said);
});

test("a step of the natives action failing is the job's setting up", async () => {
  const r = await run([{ run: { conclusion: "failure" }, jobs: [job(11, "check-core (0)", { took: 30, steps: [...setup, step("Run ./.github/actions/natives", "failure"), step("Core tests", "skipped")] }), gateFailed] }]);
  assert.equal(r.ok, true, r.said);
});

test("cut at 5 minutes after its checkout's SYN to github.com was lost: let through; with the change's own failure or no network's in its log: not", async () => {
  const steps = [
    { name: "Set up job", conclusion: "success", started_at: at(0), completed_at: at(2) },
    { name: "Run actions/checkout@v5", conclusion: "success", started_at: at(2), completed_at: at(231) },
    { name: "Station tests", conclusion: "cancelled", started_at: at(245), completed_at: at(306) },
  ];
  const jobs = [job(12, "check-station (1)", { took: 309, conclusion: "cancelled", steps }), gateFailed];
  const syn = "fatal: unable to access 'https://github.com/AFK-surf/monoid/': Failed to connect to github.com port 443 after 135088 ms: Couldn't connect to server\n";
  const cut = "##[error]The job has exceeded the maximum execution time of 5m0s\n";
  const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 12: syn + cut });
  assert.equal(ok.ok, true, ok.said);
  assert.match(ok.said, /check-station \(1\): let through: setting up took 231 s \(.*Failed to connect to github\.com port 443.*\), leaving 61 s/);
  for (const also of ["AssertionError: expected 1\n", "exit code 124\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 12: syn + also + cut });
    assert.equal(r.ok, false, also);
    assert.match(r.said, /check-station \(1\): NOT let through: ran its time out \(309 s\)/);
  }
  assert.equal((await run([{ run: { conclusion: "failure" }, jobs }], { 12: cut })).ok, false);
});

test("cut at 5 minutes after git fetch RPC failed (HTTP 408 / curl 16 / curl 56): let through; non-transport HTTP or hard failure: not", async () => {
  // Mirrors #8731 natives-mac-reader job 139410496631 (run 45671346689): checkout failed after 181 s on git RPC 408/curl 56,
  // zero own steps ran, and GitHub recorded completed_at 329 s after started_at (cancelled).
  const steps = [
    { name: "Set up job", conclusion: "success", started_at: at(15), completed_at: at(28) },
    { name: "Run echo \"JOB_END=...\" >> \"$GITHUB_ENV\"", conclusion: "success", started_at: at(28), completed_at: at(28) },
    { name: "Run actions/checkout@v5", conclusion: "failure", started_at: at(28), completed_at: at(209) },
    { name: "Post Run actions/checkout@v5", conclusion: "success", started_at: at(209), completed_at: at(209) },
    { name: "Complete job", conclusion: "success", started_at: at(209), completed_at: at(209) },
  ];
  const jobs = [job(13, "natives-mac-reader", { took: 329, conclusion: "cancelled", steps }), gateFailed];
  const cut = "##[error]The job has exceeded the maximum execution time of 5m0s\n";
  for (const rpc of [
    "##[error]error: RPC failed; HTTP 408 curl 22 The requested URL returned error: 408\n",
    "##[error]error: RPC failed; curl 56 Connection died, tried 5 times before giving up\n",
    "##[error]error: RPC failed; curl 16 Error in the HTTP2 framing layer\n",
    "##[error]error: RPC failed; curl 92 HTTP/2 stream 1 was not closed cleanly\n",
  ]) {
    const ok = await run([{ run: { conclusion: "failure" }, jobs }], { 13: rpc + cut });
    assert.equal(ok.ok, true, rpc + "\n" + ok.said);
    assert.match(ok.said, /natives-mac-reader: let through: setting up took 194 s \(.*RPC failed; .*\), leaving 0 s/);
    const withHard = await run([{ run: { conclusion: "failure" }, jobs }], { 13: rpc + "AssertionError: expected 1\n" + cut });
    assert.equal(withHard.ok, false, rpc);
  }
  for (const nonTransport of [
    "##[error]error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\n",
    "##[error]error: RPC failed; HTTP 404 curl 22 The requested URL returned error: 404\n",
    "##[error]error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 500\n",
  ]) {
    const denied = await run([{ run: { conclusion: "failure" }, jobs }], { 13: nonTransport + cut });
    assert.equal(denied.ok, false, nonTransport + "\n" + denied.said);
  }
});

test("retried-and-succeeded checkout RPC line does not excuse a later own-step test failure", async () => {
  const jobs = [job(14, "check-station (2)", { took: 110, steps: [...setup, step("Station tests", "failure")] }), gateFailed];
  const rpc = "##[error]error: RPC failed; curl 56 Connection died, tried 5 times before giving up\n";
  for (const soft of ["not ok 3 - some test\n", "✖ some test\n", "· tests: station 2/6 … FAILED (12 s)\n"]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs }], { 14: rpc + soft });
    assert.equal(r.ok, false, soft + "\n" + r.said);
    assert.match(r.said, /check-station \(2\): NOT let through/);
  }
});

// Trimmed from #7864, windows-natives job 136520782682:
// https://github.com/AFK-surf/monoid/actions/runs/44803265194/job/136520782682
const missingPrebuild = String.raw`2026-11-20T19:34:41.3524146Z native: engine win32-x64 8a82aa4af46cae64467ef117: downloaded (2.6 MB, 0.5 s)
2026-11-20T19:34:41.3578846Z C:\Users\runneradmin\AppData\Local\stillfail-native\engine\win32-x64-8a82aa4af46cae64467ef117
2026-11-20T19:34:42.3166623Z native: shell win32-x64 bea4624b4d0bc846edb816bc is not prebuilt: run the prebuild workflow on the branch, gh workflow run prebuild.yml -R AFK-surf/monoid --ref fix/mesh-prefer-direct (or on a Mac, node scripts/native.ts prebuild shell:win32-x64)
2026-11-20T19:34:42.3754834Z ##[error]Process completed with exit code 1.
`;
const missingJobs = [job(136520782682, "windows-natives", { took: 22, steps: [...setup, step("Fetch Windows natives", "failure")] }), gateFailed];
const missingAttempt = { run: { conclusion: "failure" }, jobs: missingJobs };

test("a missing native artifact stopped the job before its work: let through", async () => {
  const r = await run([missingAttempt], { 136520782682: missingPrebuild });
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /stopped before its work: native: shell win32-x64/);
});

test("a missing prebuild does not excuse another failure, even beside a network error", async () => {
  for (const failure of ["AssertionError: expected a reply", "error[E0308]: mismatched types", "test/a.test.ts: left running after its tests", "exit code 124", "The job has exceeded the maximum execution time", "not ok 1 - a test", "✖ a test", "tests FAILED", "test foo failed", "##[error]another step failed", "Error: cannot open input"]) {
    const r = await run([missingAttempt], { 136520782682: missingPrebuild + failure + "\n504 Gateway Time-out\n" });
    assert.equal(r.ok, false, failure + "\n" + r.said);
  }
});

test("prebuilt words, partial diagnostics and inconsistent targets do not excuse failure", async () => {
  for (const log of ["prebuilt artifact was downloaded", "native: shell win32-x64 key is not prebuilt", missingPrebuild.replace("run the prebuild workflow", "check the prebuilt files"), missingPrebuild.replace("prebuild shell:win32-x64", "prebuild shell:linux-x64"), missingPrebuild.replace("native: shell", "echo native: shell")]) {
    assert.equal((await run([missingAttempt], { 136520782682: log })).ok, false, log);
  }
});

test("a missing prebuild does not excuse a second failed step or an exhausted time limit", async () => {
  for (const options of [
    { steps: [...setup, step("Fetch natives", "failure"), step("Another step", "failure")] },
    { took: 295, steps: [...setup, step("Fetch natives", "failure")] },
  ]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [job(136520782682, "windows-natives", options)] }], { 136520782682: missingPrebuild });
    assert.equal(r.ok, false, r.said);
  }
});

// Three jobs GitHub left open after their last step and then recorded cancelled (2026-12-10), as its API gave them:
// a hosted Mac's (recorded at 301 s), a hosted Linux runner's and, in AFK-surf/Cue, a Windows one's.
const HUNG = JSON.parse(readFileSync(new URL("./gate-rerun-check.hung.json", import.meta.url), "utf8"));
const hungRun = (j, logs) => run([{ run: { conclusion: "failure" }, jobs: [j, gateFailed] }], logs);

test("a job GitHub recorded cancelled a while after every step passed: let through, no log read", async () => {
  for (const hung of HUNG) {
    const r = await hungRun(hung);
    assert.equal(r.ok, true, `${hung.name}: ${r.said}`);
    assert.match(r.said, new RegExp(`${hung.name}: let through: every step passed, the last ending \\d+ s in; GitHub recorded it cancelled \\d+ s later`));
    assert.equal((await judge(hung, { conclusion: "failure" }, () => { throw new Error("no log is read"); })).ok, true, hung.name);
  }
  // (the Mac's was recorded past the 285 s a job that ran out is known by: its steps had ended at 228 s, idle 73 s)
  assert.match((await hungRun(HUNG[0])).said, /the last ending 228 s in; GitHub recorded it cancelled 73 s later/);
});

test("a job cancelled with its steps cut, out of order, ended past a job's time or idle only a moment, or timed out: not let through", async () => {
  const mac = HUNG[0];
  const t0 = Date.parse(mac.started_at);
  const withStep = (i, change) => ({ ...mac, steps: mac.steps.map((s, k) => (k === i ? { ...s, ...change } : s)) });
  // Every step moved so the last ends `end` s in, the job recorded ended `recorded` s in.
  const moved = (end, recorded, conclusion = "cancelled") => {
    const k = (end * 1000) / (Date.parse(mac.steps.at(-1).completed_at) - t0);
    const at = (iso) => new Date(t0 + Math.round((Date.parse(iso) - t0) * k)).toISOString();
    return { ...mac, conclusion, completed_at: new Date(t0 + recorded * 1000).toISOString(), steps: mac.steps.map((s) => ({ ...s, started_at: at(s.started_at), completed_at: at(s.completed_at) })) };
  };
  const build = mac.steps.findIndex((s) => s.name === "Build and run macOS host contracts/integration");
  for (const [why, j] of [
    ["its build cancelled where the time ran out", withStep(build, { conclusion: "cancelled" })],
    ["a step with no end", withStep(build, { completed_at: null })],
    ["a step said to end before it began", withStep(3, { completed_at: mac.started_at })],
    ["a step said to begin before the one before it ended", withStep(10, { started_at: mac.steps[2].started_at })],
    ["its work ending at 285 s", moved(285, 360)],
    ["its own 180 s limit: work ended at 180 s, cancelled at 181 s", moved(180, 181)],
    ["idle 29 s", moved(180, 180 + IDLE_S - 1)],
    ["timed out, however long after", moved(180, 300, "timed_out")],
    ["every step passed but the job failed", { ...mac, conclusion: "failure" }],
    // (the runner stopped answering after a step of its setting up: its silence is no idle after work done)
    ["its steps stopping after its setting up, cancelled at 301 s", { ...mac, steps: mac.steps.slice(0, mac.steps.findIndex((s) => s.name === "Run ./.github/actions/pion-cas") + 1) }],
  ]) {
    const r = await hungRun(j, { [mac.id]: "##[error]The job has exceeded the maximum execution time of 5m0s\n" });
    assert.equal(r.ok, false, `${why}: ${r.said}`);
    assert.doesNotMatch(r.said, /every step passed/, why);
  }
  // (idle IDLE_S: GitHub's open job)
  assert.equal((await hungRun(moved(180, 180 + IDLE_S))).ok, true);
});

// #11527's station-host-macos-sessions (job 149419587852, a hosted Mac), as GitHub's API gave it, and its log's lines
// at the end of its tests and through its pion-cas save, which timed out at its minute while the runner was still
// getting the action's download.
const PION_CAS = JSON.parse(readFileSync(new URL("./gate-rerun-check.pion-cas.json", import.meta.url), "utf8"));
const PION_CAS_LOG =
  `2026-12-10T19:06:28.9183860Z {"ok":true,"total":2183,"passed":2183,"failed":0}\n` +
  "2026-12-10T19:06:29.0394780Z Prepare all required actions\n" +
  "2026-12-10T19:06:29.0395990Z Getting action download info\n" +
  "2026-12-10T19:07:29.0964380Z ##[error]The action 'Run ./.github/actions/pion-cas' has timed out after 1 minutes.\n" +
  "2026-12-10T19:07:29.1110190Z Post job cleanup.\n";
const stalled = (name) => `Prepare all required actions\nGetting action download info\n##[error]The action '${name}' has timed out after 1 minutes.\nPost job cleanup.\n`;

test("every failed step timed out while the runner got its action's download, the log naming it: let through", async () => {
  const r = await run([{ run: { conclusion: "failure" }, jobs: [PION_CAS, gateFailed] }], { [PION_CAS.id]: PION_CAS_LOG });
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /station-host-macos-sessions: let through: Run \.\/\.github\/actions\/pion-cas timed out while the runner got its action's download, none of it run/);
  // (its restore, under the same name, passed: one line for its one failed step)
  assert.equal(PION_CAS.steps.filter((s) => s.name === "Run ./.github/actions/pion-cas").length, 2);
  // two failed steps of that name, a stall line for each
  const two = job(18, "j", { took: 200, steps: [...setup, step("Run ./.github/actions/pion-cas", "failure"), step("Run ./.github/actions/pion-cas", "failure")] });
  const both = await run([{ run: { conclusion: "failure" }, jobs: [two, gateFailed] }], { 18: stalled("Run ./.github/actions/pion-cas") + stalled("Run ./.github/actions/pion-cas") });
  assert.equal(both.ok, true, both.said);
});

test("a download stall naming another step, a failed step it does not name, output between, or the change's failure beside it: not let through", async () => {
  const jobOf = (steps) => job(17, "station-host-macos-sessions", { took: 200, steps: [...setup, ...steps] });
  const one = jobOf([step("Run ./.github/actions/pion-cas", "failure")]);
  const two = jobOf([step("Host tests", "failure"), step("Run ./.github/actions/pion-cas", "failure")]);
  for (const [why, j, log] of [
    ["it names another step", one, stalled("Run ./.github/actions/node")],
    ["a second failed step it does not name", two, "not ok 3 - the sessions host answers\n" + stalled("Run ./.github/actions/pion-cas")],
    ["a line between the two", one, stalled("Run ./.github/actions/pion-cas").replace("Getting action download info\n", "Getting action download info\n##[group]Run pionc cache prune\n")],
    ["a step timed out on its own", one, "##[error]The action 'Run ./.github/actions/pion-cas' has timed out after 1 minutes.\n"],
    ["the change's failure for certain beside it", one, "AssertionError [ERR_ASSERTION]: 1 !== 2\n" + stalled("Run ./.github/actions/pion-cas")],
    // (pion-cas runs twice under one name, its restore and its save: one stall line explains one of them)
    ["two failed steps of one name, one stall line", jobOf([step("Run ./.github/actions/pion-cas", "failure"), step("Host tests", "skipped"), step("Run ./.github/actions/pion-cas", "failure")]), "line 92: HOST_GIT_LOCKS: unbound variable\n" + stalled("Run ./.github/actions/pion-cas")],
  ]) {
    const r = await run([{ run: { conclusion: "failure" }, jobs: [j, gateFailed] }], { 17: log });
    assert.equal(r.ok, false, `${why}: ${r.said}`);
    assert.doesNotMatch(r.said, /none of it run/, why);
  }
});

// feat/serverless-stations' check-mac (job 149284980301), the one rerun let through for its setting up since
// 2026-12-08 (its natives listing met GitHub's 503s): still let through as before, its log unread.
test("the setting up's failure let through before is let through as before", async () => {
  const natives = JSON.parse(readFileSync(new URL("./gate-rerun-check.natives.json", import.meta.url), "utf8"));
  const r = await run([{ run: { conclusion: "failure" }, jobs: [natives, gateFailed] }]);
  assert.equal(r.ok, true, r.said);
  assert.match(r.said, /check-mac: let through: only its setting up failed \(Run \.\/\.github\/actions\/natives\)/);
});
