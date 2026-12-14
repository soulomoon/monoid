#!/usr/bin/env node
// A branch's run attempted again (GitHub's "Re-run jobs") goes through its gate (pipeline.yml) only where every job
// that failed or was cancelled before stopped before doing its work, or failed for GitHub or the network.
// A check that fails and passes on the same commit let something uncontrolled in. Find and remove it, never rerun green (the root
// AGENTS.md). Let through, a job of an attempt before:
//   - that never ran what it is for: no runner took it, it has no steps, or what failed of it is only the job's setting
//     up (its runner's own steps, the checkout, the caches and artifacts, the toolchains: INFRA_STEP);
//   - stopped at native.ts's exact missing-prebuild diagnostic, with no other failed step or failure in its log.
//     The native build or test never started. Supplying its artifact lets that work start on the next attempt;
//   - cancelled with its whole run (a push after it, by hand, a dead runner's queue given up), before a job's time;
//   - recorded cancelled by GitHub after its work had ended: every step succeeded or was skipped, the last the runner's
//     own `Complete job`, ending within
//     RAN_OUT_S, and the job stood idle IDLE_S or more after it before GitHub recorded it ended (its runners leave a
//     job open after its last step now and then, on macOS, Windows and Linux alike: station-host-macos-build ended its
//     steps at 228 s and was recorded cancelled at 301 s). One cancelled with less idle, its run not cancelled, was
//     cut at its own limit (natives' 2 minutes, desktop-updater-mac's 3): not let through. Its log is not read;
//   - each of whose failed steps the runner timed out getting its action's download for: the log names that step in
//     `The action '<step>' has timed out after N minutes.` on the line right after `Getting action download info`,
//     nothing said between (STALLED), a line for each failed step of that name. None of the action ran;
//   - whose step failed with GitHub's or the network's failure in its log (INFRA_LOG), and nothing in it that is the
//     change's own for certain (HARD_FAILED). Its log is read in that order: what is the change's for certain, then
//     GitHub's or the network's, then a check's summary of a failure (SOFT_FAILED: scripts/check.sh's `… FAILED`, which
//     it says of a step that met a 504 too).
// Never one that ran its time out: 285 s or more (a job's 5 minutes, less what its runner takes to cut it), or a limit
// said in its log (scripts/with-timeout.sh's, the job's own), unless its setting up took 120 s or more of it for
// GitHub's or the network's sake (said in its log, nothing of the change's beside it) and its own steps were left well
// short of the time (a checkout's SYN lost to github.com, 135 s on Linux's retries: #7395's check-station (1)). What
// cannot be read (a log gone) is not let through.
// The attempts' jobs are read from GitHub's API (GH_TOKEN, actions: read), or, for the tests, from
// GATE_RERUN_FIXTURE_DIR: attempt-<n>.json ({ run: { conclusion }, jobs: [...] }, the API's shapes) and
// logs/<job id>.txt.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Seconds a job may run before it counts as having run its time out (a job's 5 minutes, less the runner's cutting). */
export const RAN_OUT_S = 285;
/** The steps that only set a job up: the runner's own, the checkout, the caches and artifacts, the toolchains. */
export const INFRA_STEP =
  /^(Set up job|Complete job|Post |Checkout|Run actions\/(checkout|cache|upload-artifact|download-artifact|setup-node)|Run \.\/\.github\/actions\/(node|setup|apt|msvc|(?:mbui-)?moonbit|natives))/;
/** GitHub's or the network's failure, as a log says it. */
export const INFRA_LOG = [
  /\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
  /\bHTTP\/[0-9.]+ 50[234]\b|\bstatus(?: code)?:? 50[234]\b|\breturned 50[234]\b/i,
  /Runner lost communication|lost communication with the server/i,
  /TLS handshake timeout/i,
  /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up)\b.*\b(github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b/,
  /\b(github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b.*\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up)\b/,
  /Failed to connect to (github\.com|githubusercontent\.com|results-receiver|nuget\.org|nodejs\.org)\b/i,
];
/** Git fetch RPC transport failures (408/502-504 or curl transport codes). Used only in the starved-setup branch so a
 * retried-and-succeeded checkout line cannot excuse a later own-step test failure. */
export const GIT_RPC = /\berror: RPC failed; (?:HTTP (?:408|50[234])\b|curl (?:16|18|28|35|52|55|56|92)\b)/i;
/** The runner shut down under the job: GitHub's, but only before the job's time (after it, the job ran out). */
const SHUTDOWN = /The runner has received a shutdown signal/i;
/** What is the change's own for certain, whatever else its log says: a limit reached, an assertion, a compiler's error, a
 * process a test file left running, a MoonBit test's failure. Never let through, a 504 beside it or not. */
export const HARD_FAILED = [
  /\bexit(ed)?( with)?( code)?:? 124\b/i,
  /\bnot done after\b/,
  /exceeded the maximum execution time/i,
  /AssertionError|ERR_ASSERTION/,
  /\berror(\[E\d+\]|: could not compile| TS\d+)/,
  /: left running after its tests/,
  /^\[[^\]]+\] test .+ failed/m,
];
/** A check's summary of a failure: the change's, unless GitHub's or the network's failure is said beside it. */
export const SOFT_FAILED = [/\bFAILED\b/, /\btest\b.*\bfailed\b/i, /^✖ /m, /^not ok \d/m];

/** The runner asking GitHub for an action's download and the step's time running out with nothing said between: none
 * of the action ran (a step that ran and then timed out says its `Run` lines first). Names the step it was. */
const STALLED = /^Getting action download info\n##\[error\]The action '([^'\n]+)' has timed out after \d+ minutes?\.$/gm;

/** Seconds a job stood idle after its last step before GitHub recorded it ended, at least, for GitHub's open job: one
 * cut at its own limit is recorded a second or two after its last step; the four open ones seen idled 66 to 147 s. */
export const IDLE_S = 30;

/** native.ts's CI refusal before a build starts. Match the full diagnostic, including the same part and target twice. */
const MISSING_PREBUILD = /^native: ([a-z][a-z0-9-]*) ([a-z0-9]+(?:-[a-z0-9]+)+) [a-f0-9]{24} is not prebuilt: run the prebuild workflow on the branch, gh workflow run prebuild\.yml -R AFK-surf\/monoid --ref \S+ \(or on a Mac, node scripts\/native\.ts prebuild \1:\2\)$/;

/** Seconds of setting up that, with GitHub's or the network's failure in its log, leave a job that ran its time out
 * let through, its own steps having had less than its time (RAN_OUT_S less a minute). */
export const STARVED_S = 120;

/** Seconds into the job its last step ended and seconds it then stood idle, where every step succeeded or was skipped,
 * each saying its start and end in order, and the last is the runner's own `Complete job`, succeeded (a runner that
 * stopped answering after some step reported no more); else null. Read from the job as the jobs' listing gives it. */
function ended(job, steps) {
  if (steps.length === 0 || steps.at(-1).name !== "Complete job" || steps.at(-1).conclusion !== "success") return null;
  const t0 = Date.parse(job.started_at), end = Date.parse(job.completed_at);
  if (!Number.isFinite(t0) || !Number.isFinite(end)) return null;
  let at = t0;
  for (const s of steps) {
    if (s.conclusion !== "success" && s.conclusion !== "skipped") return null;
    const a = Date.parse(s.started_at), b = Date.parse(s.completed_at);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < at || b < a) return null;
    at = b;
  }
  return { in: (at - t0) / 1000, idle: (end - at) / 1000 };
}

const seconds = (j) => (j.started_at && j.completed_at ? (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000 : 0);
const BAD = new Set(["failure", "timed_out", "cancelled"]);

/** Strips each log line's timestamp (`2026-11-17T09:20:19.1234567Z `), which GitHub writes before it. */
const lines = (log) => log.replace(/^\d{4}-\d\d-\d\dT[0-9:.]+Z /gm, "");

/**
 * Why a job of an attempt before is let through ({ ok: true, why }) or not ({ ok: false, why }).
 * @param job the API's job; @param run the attempt's run ({ conclusion }); @param log reads the job's log (null: gone).
 */
export async function judge(job, run, log) {
  const took = Math.round(seconds(job));
  if (!job.runner_name) return { ok: true, why: "no runner took it" };
  const steps = job.steps ?? [];
  // (GitHub records its open jobs cancelled; one timed out is cut at its own limit, whatever ran in it)
  const done = job.conclusion === "cancelled" ? ended(job, steps) : null;
  if (done && done.in < RAN_OUT_S && done.idle >= IDLE_S) {
    return { ok: true, why: `every step passed, the last ending ${Math.round(done.in)} s in; GitHub recorded it cancelled ${Math.round(done.idle)} s later` };
  }
  if (done && run.conclusion !== "cancelled" && done.in < RAN_OUT_S) {
    return { ok: false, why: `cancelled ${Math.round(done.idle)} s after its last step ended (${took} s in): cut at its own limit` };
  }
  if (job.conclusion === "timed_out" || took >= RAN_OUT_S) {
    const sum = (list) => Math.round(list.reduce((n, s) => n + seconds(s), 0));
    const infraTook = sum(steps.filter((s) => INFRA_STEP.test(s.name)));
    const ownTook = sum(steps.filter((s) => !INFRA_STEP.test(s.name)));
    if (job.conclusion !== "timed_out" && infraTook >= STARVED_S && ownTook < RAN_OUT_S - 60) {
      const text = await log();
      if (text != null) {
        const said = lines(text);
        // (GitHub's cut at the job's 5 minutes says it exceeded the maximum execution time: that alone is not the change's)
        const hard = HARD_FAILED.filter((p) => !/exceeded the maximum execution time/.test(p.source)).find((p) => p.test(said));
        const p = [...INFRA_LOG, GIT_RPC].find((q) => q.test(said));
        const infra = p && (said.split("\n").find((l) => p.test(l))?.trim().slice(0, 160) ?? String(p));
        if (!hard && infra) return { ok: true, why: `setting up took ${infraTook} s (${infra}), leaving ${ownTook} s` };
      }
    }
    return { ok: false, why: `ran its time out (${took} s)` };
  }
  if (steps.length === 0) return { ok: true, why: "it ran no step" };
  const failed = steps.filter((s) => BAD.has(s.conclusion));
  const own = failed.filter((s) => !INFRA_STEP.test(s.name));
  if (own.length === 0) return { ok: true, why: failed.length ? `only its setting up failed (${failed.map((s) => s.name).join(", ")})` : "none of its steps failed" };
  const names = own.map((s) => s.name).join(", ");
  if (job.conclusion === "cancelled" && run.conclusion === "cancelled") {
    return { ok: true, why: `cancelled with its run after ${took} s (in ${names})` };
  }
  const text = await log();
  if (text == null) return { ok: false, why: `${names} failed, and its log cannot be read to say why` };
  const said = lines(text);
  const first = (patterns) => {
    const p = patterns.find((q) => q.test(said));
    return p && (said.split("\n").find((l) => p.test(l))?.trim().slice(0, 160) ?? String(p));
  };
  const hard = first(HARD_FAILED);
  if (hard) return { ok: false, why: `${names} failed: ${hard}` };
  const logLines = said.split(/\r?\n/);
  const missing = logLines.find((line) => MISSING_PREBUILD.test(line));
  if (missing) {
    // Only the exact diagnostic and its exit-code wrapper can explain this failure. In particular, a network
    // error beside an unrelated test summary must not hide that summary through the INFRA_LOG branch below.
    const other = logLines.find((line) => !MISSING_PREBUILD.test(line) &&
      (SOFT_FAILED.some((p) => p.test(line)) ||
        (/^(?:##\[error\]|::error::|\w*Error:|error:|fatal:)/i.test(line) && line !== "##[error]Process completed with exit code 1.")));
    if (job.conclusion !== "failure" || failed.length !== 1 || other) {
      return { ok: false, why: `${names} failed beside a missing prebuild: ${other || "another step failed or the job was cancelled"}` };
    }
    return { ok: true, why: `${names} stopped before its work: ${missing}` };
  }
  // (every failed step named by the runner's download stall, on the line after it asked for the action, one such line
  // for each failed step of that name: a workflow runs one action under one name more than once; any other: below)
  const stalled = new Map();
  for (const m of said.matchAll(STALLED)) stalled.set(m[1], (stalled.get(m[1]) ?? 0) + 1);
  const failedOf = new Map();
  for (const s of failed) failedOf.set(s.name, (failedOf.get(s.name) ?? 0) + 1);
  if ([...failedOf].every(([name, n]) => (stalled.get(name) ?? 0) >= n)) {
    return { ok: true, why: `${names} timed out while the runner got its action's download, none of it run` };
  }
  const infra = first([...INFRA_LOG, SHUTDOWN]);
  if (infra) return { ok: true, why: `${names} failed for GitHub's or the network's sake: ${infra}` };
  const soft = first(SOFT_FAILED);
  if (soft) return { ok: false, why: `${names} failed: ${soft}` };
  return { ok: false, why: `${names} failed, and its log says nothing of GitHub's or the network's` };
}

/** Where the attempts are read from: GitHub's API, or a test's directory. */
export function source(env = process.env) {
  if (env.GATE_RERUN_FIXTURE_DIR) {
    const dir = env.GATE_RERUN_FIXTURE_DIR;
    return {
      attempt: async (n) => JSON.parse(await readFile(join(dir, `attempt-${n}.json`), "utf8")),
      log: async (id) => readFile(join(dir, "logs", `${id}.txt`), "utf8").catch(() => null),
    };
  }
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const id = env.GITHUB_RUN_ID;
  if (!token || !repo || !id) throw new Error("GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID are needed");
  const get = async (path, accept = "application/vnd.github+json") => {
    // (timer: a timeout, the job's own 2 minutes being what it has)
    const res = await fetch(`${api}${path}`, { headers: { authorization: `Bearer ${token}`, accept, "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
    return res;
  };
  return {
    attempt: async (n) => {
      const run = await (await get(`/repos/${repo}/actions/runs/${id}/attempts/${n}`)).json();
      const jobs = [];
      for (let page = 1; ; page++) {
        const got = await (await get(`/repos/${repo}/actions/runs/${id}/attempts/${n}/jobs?per_page=100&page=${page}`)).json();
        jobs.push(...got.jobs);
        if (got.jobs.length < 100 || jobs.length >= got.total_count) break;
      }
      return { run, jobs };
    },
    log: async (job) => get(`/repos/${repo}/actions/jobs/${job}/logs`, "application/vnd.github+json").then((r) => r.text(), () => null),
  };
}

/** Every attempt before this one judged; prints each job let through or not; whether all were. */
export async function check(env = process.env, out = console) {
  const attempt = Number(env.GITHUB_RUN_ATTEMPT || "1");
  if (!(attempt > 1)) return true;
  const from = source(env);
  const refused = [];
  for (let n = 1; n < attempt; n++) {
    const { run, jobs } = await from.attempt(n);
    for (const job of jobs) {
      // (the gate itself failed for the jobs it waits on: those are judged)
      if (!BAD.has(job.conclusion) || job.name === "gate") continue;
      const v = await judge(job, run, () => from.log(job.id));
      out.log(`attempt ${n}: ${job.name}: ${v.ok ? "let through" : "NOT let through"}: ${v.why}`);
      if (!v.ok) refused.push(`attempt ${n}: ${job.name}: ${v.why}`);
    }
  }
  if (refused.length === 0) return true;
  out.log(
    `::error::This run is attempt ${attempt}, and an attempt before it failed for what the change does, not for GitHub's or the network's sake:\n` +
      refused.map((r) => `  ${r}`).join("\n") +
      "\nA check that failed, or ran its time out, is never rerun green: find what let it fail, fix it in a new commit and push that (the root AGENTS.md).",
  );
  return false;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  check().then(
    (ok) => process.exit(ok ? 0 : 1),
    (e) => {
      console.log(`::error::the attempts before this one could not be read: ${e.message}`);
      process.exit(1);
    },
  );
}
