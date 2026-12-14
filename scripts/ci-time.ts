// How long a run of the pipeline (.github/workflows/pipeline.yml) took, against what it should: the time from its
// first job starting to its last ending, the jobs on the way, and the longest steps. A run over its budget says so,
// and what to look at first: what got slower (a step, a missed cache, a test waiting in real time, a queue), fixed or
// the budget changed on purpose.
//   node scripts/ci-time.ts <run id> [attempt]   the run's times as text; exit 3 when over budget
//   node scripts/ci-time.ts <run id> --json      the same, as JSON
//   node scripts/ci-time.ts <run id> <attempt> --released   `true` when that attempt's put or tui-put succeeded
// Reads the run through `gh api` (GH_TOKEN in CI). `.github/workflows/pipeline-after.yml` runs it on each main run of the
// pipeline once that run has ended (outside the pipeline's concurrency group, which the next run waits on), into its
// summary; a station's watch runs it on each run that ends and wakes an agent for one over budget.
import { execFileSync } from "node:child_process";

/** Seconds a run may take, from its first job starting to its last ending. */
export const BUDGET = {
  /** A branch: the check, and what main would deploy built beside it (2026-10-04: ~100 s with caches warm). */
  branch: 180,
  /** main, releasing nothing (docs, the site): the check (~40 s) and the tag. */
  main: 180,
  /** A branch or main that checked the Android app (check-android, its build, and check-android-lint beside it on
   * GitHub's runners): lint, which reads each module whole on one of their four cores, takes 240-250 s of Gradle on a
   * branch that changes the app, about 300 with its job's setup, and stays there as asked (2026-10-17: not the CI Mac's);
   * nothing deploys after it (2026-10-18, #607). */
  android: 330,
  /** main, releasing apps or the station: the check, the API, then the releases side by side (Android's the longest). */
  release: 480,
} as const;

const REPO = process.env.GITHUB_REPOSITORY ?? "AFK-surf/monoid";
const RELEASES = new Set(["station", "android", "desktop", "desktop-win", "static"]);

type Step = { name: string; started_at: string | null; completed_at: string | null };
type Job = { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null; steps?: Step[] };
type Run = { head_branch: string; head_sha: string; run_attempt: number; html_url: string; run_started_at: string };

const TRANSIENT_API_ERROR =
  /\bHTTP (?:50[0234]|429)\b|\b(?:50[0234] (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)|connection reset by peer|i\/o timeout|TLS handshake timeout|error connecting to api\.github\.com|ECONNRESET|ETIMEDOUT|socket hang up)\b/i;

export function retryApi<T>(fn: () => T, opts?: { attempts?: number; sleepMs?: (ms: number) => void }): T {
  const attempts = opts?.attempts ?? 4;
  const sleep = opts?.sleepMs ?? ((ms: number) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  });
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const msg = `${(err as { message?: string })?.message ?? ""}\n${(err as { stderr?: string })?.stderr ?? ""}`;
      if (i === attempts || !TRANSIENT_API_ERROR.test(msg)) throw err;
      sleep(i * 2000);
    }
  }
  throw lastErr;
}

const api = <T>(path: string): T =>
  retryApi(() => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 64 << 20 })));
const secs = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 1000);

export function timing(id: string, attempt?: number) {
  const n = attempt ?? api<Run>(`repos/${REPO}/actions/runs/${id}`).run_attempt;
  const run = api<Run>(`repos/${REPO}/actions/runs/${id}/attempts/${n}`);
  const jobs = api<{ jobs: Job[] }>(`repos/${REPO}/actions/runs/${id}/attempts/${n}/jobs?per_page=100`).jobs.filter(
    // Ran (not skipped), and not the job measuring it; in an attempt after the first, ran in it: the jobs a re-run of the
    // failed ones keeps from before carry their old times, and the hours between the attempts were counted as the run's
    // (windows-station's second attempt, 576 s of which 180 s waiting for it to be asked, 2026-10-10).
    (j) => j.started_at && j.completed_at && j.conclusion !== "skipped" && j.name !== "timing" && (n === 1 || j.started_at >= run.run_started_at),
  ) as (Job & { started_at: string; completed_at: string })[];
  if (jobs.length === 0) return undefined;
  const start = jobs.map((j) => j.started_at).sort()[0]!;
  const end = jobs.map((j) => j.completed_at).sort().at(-1)!;
  const branchKind = run.head_branch !== "main" ? "branch" : jobs.some((j) => RELEASES.has(j.name)) ? "release" : "main";
  const kind =
    branchKind === "release" ? branchKind
    : jobs.some((j) => j.name.startsWith("check-android")) ? "android"
    : branchKind;
  const steps = jobs
    .flatMap((j) => (j.steps ?? []).filter((s) => s.started_at && s.completed_at).map((s) => ({ job: j.name, step: s.name, seconds: secs(s.started_at!, s.completed_at!) })))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 8);
  return {
    id,
    attempt: n,
    url: run.html_url,
    branch: run.head_branch,
    commit: run.head_sha.slice(0, 8),
    kind,
    seconds: secs(start, end),
    budget: BUDGET[kind],
    /** Waiting for a runner before the first job: not counted, said when it is long. */
    queued: secs(run.run_started_at, start),
    jobs: jobs
      .map((j) => ({ name: j.name, conclusion: j.conclusion, from: secs(start, j.started_at), seconds: secs(j.started_at, j.completed_at) }))
      .sort((a, b) => a.from - b.from),
    steps,
  };
}

/** Whether a pipeline attempt put a release out (one of its parts' `put-*`, or `tui-put`, succeeded; `put`, all
 * parts' at once, before them): what pipeline-after's release-prune waits for, as release-prune did inside the
 * pipeline (`needs: [put, tui-put]`). */
export function released(jobs: Pick<Job, "name" | "conclusion">[]) {
  return jobs.some((j) => (j.name === "put" || j.name.startsWith("put-") || j.name === "tui-put") && j.conclusion === "success");
}

/** Every job of a run's attempt, a page of 100 at a time (one call for the pipeline's ~70). */
export function jobsOf(id: string, attempt: number, get: <T>(path: string) => T = api) {
  const all: Job[] = [];
  for (let page = 1; ; page++) {
    const { jobs } = get<{ jobs: Job[] }>(`repos/${REPO}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
    all.push(...jobs);
    if (jobs.length < 100) return all;
  }
}

export function text(t: NonNullable<ReturnType<typeof timing>>) {
  const over = t.seconds > t.budget;
  const lines = [
    `${over ? "OVER BUDGET" : "ok"}: run ${t.id} (attempt ${t.attempt}, ${t.kind}, ${t.branch} ${t.commit}) took ${t.seconds} s of ${t.budget} s` +
      (t.queued > 60 ? `, after ${t.queued} s waiting for a runner` : ""),
    t.url,
    "",
    "jobs (start → seconds):",
    ...t.jobs.map((j) => `  +${String(j.from).padStart(4)} s  ${String(j.seconds).padStart(4)} s  ${j.name}${j.conclusion === "success" ? "" : ` (${j.conclusion})`}`),
    "",
    "longest steps:",
    ...t.steps.map((s) => `  ${String(s.seconds).padStart(4)} s  ${s.job} › ${s.step}`),
  ];
  return lines.join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [id, second, third] = process.argv.slice(2);
  if (!id) {
    console.error("usage: node scripts/ci-time.ts <run id> [attempt | --json] | <run id> <attempt> --released");
    process.exit(2);
  }
  if (third === "--released") {
    console.log(String(released(jobsOf(id, Number(second)))));
    process.exit(0);
  }
  const t = timing(id, second && second !== "--json" ? Number(second) : undefined);
  if (!t) {
    console.log(`run ${id}: no job ran`);
    process.exit(0);
  }
  console.log(second === "--json" ? JSON.stringify(t) : text(t));
  if (t.seconds > t.budget) process.exit(3);
}
