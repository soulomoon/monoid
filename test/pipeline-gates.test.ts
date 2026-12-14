// The gates of main's release tail as GitHub evaluates them, read from the workflows themselves: pipeline.yml's
// `planned-out` (every part the plan said changed went out, or main's run fails: the step timing ran before it moved
// out) and pipeline-after.yml (timing, and release-prune behind a `released` read outside the production environment).
// Each case is a run's job results and its event, and what must follow. No credentials, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pipeline = readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8");
const betaStation = readFileSync(new URL("../.github/workflows/beta-station.yml", import.meta.url), "utf8");
const after = readFileSync(new URL("../.github/workflows/pipeline-after.yml", import.meta.url), "utf8");

// --- a GitHub Actions expression evaluator, for what these `if:`s use -----------------------------------------------
// A job's `if:` sees the workflow's cancellation (cancelled()) and its needs' results (success(): every need succeeded;
// failure(): one failed); without a status function GitHub adds `success() &&`. Steps are not modelled: the jobs here
// have one step and no `if:` on it.
type Ctx = { lookup: (path: string) => unknown; cancelled: boolean; needs: string[] };
type Tok = { t: "id" | "str" | "num" | "op" | "(" | ")" | "," ; v: string };

function tokens(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\$\{\{|\}\})|('(?:[^']|'')*')|(&&|\|\||==|!=|!|\(|\)|,)|([A-Za-z_][\w.-]*)|(\d+))/y;
  let m: RegExpExecArray | null;
  src = src.trim();
  let at = 0;
  while (at < src.length && (m = re.exec(src))) {
    at = re.lastIndex;
    if (m[1]) continue;
    if (m[2]) out.push({ t: "str", v: m[2].slice(1, -1).replace(/''/g, "'") });
    else if (m[3]) out.push({ t: m[3] === "(" ? "(" : m[3] === ")" ? ")" : m[3] === "," ? "," : "op", v: m[3] });
    else if (m[4]) out.push({ t: "id", v: m[4] });
    else if (m[5]) out.push({ t: "num", v: m[5] });
  }
  if (src.slice(at).trim()) throw new Error(`cannot read expression at: ${src.slice(at)}`);
  return out;
}

// GitHub compares strings ignoring case; null and missing read as ''.
const norm = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v ?? "");
const truthy = (v: unknown) => !(v === false || v === null || v === undefined || v === "" || v === 0);

function evaluate(src: string, ctx: Ctx): { value: unknown; status: boolean } {
  const ts = tokens(src);
  let i = 0;
  let status = false; // whether a status function (always, cancelled, failure, success) was named
  const peek = () => ts[i];
  const next = () => ts[i++];
  const expect = (t: Tok["t"]) => {
    const k = next();
    if (!k || k.t !== t) throw new Error(`expected ${t} in ${src}`);
  };
  const call = (name: string, args: unknown[]): unknown => {
    switch (name) {
      case "always": status = true; return true;
      case "cancelled": status = true; return ctx.cancelled;
      case "failure": status = true; return ctx.needs.some((r) => r === "failure");
      case "success": status = true; return !ctx.cancelled && ctx.needs.every((r) => r === "success");
      case "fromJSON": return JSON.parse(String(args[0]));
      case "contains": {
        const [hay, needle] = args;
        if (Array.isArray(hay)) return hay.some((x) => norm(x) === norm(needle));
        return String(norm(hay)).includes(String(norm(needle)));
      }
      default: throw new Error(`function ${name} not modelled`);
    }
  };
  const primary = (): unknown => {
    const k = next();
    if (!k) throw new Error(`unexpected end of ${src}`);
    if (k.t === "op" && k.v === "!") return !truthy(primary());
    if (k.t === "(") { const v = or(); expect(")"); return v; }
    if (k.t === "str") return k.v;
    if (k.t === "num") return Number(k.v);
    if (k.t === "id") {
      if (k.v === "true") return true;
      if (k.v === "false") return false;
      if (peek()?.t === "(") {
        next();
        const args: unknown[] = [];
        while (peek()?.t !== ")") { args.push(or()); if (peek()?.t === ",") next(); }
        expect(")");
        return call(k.v, args);
      }
      return ctx.lookup(k.v);
    }
    throw new Error(`unexpected ${k.v} in ${src}`);
  };
  const cmp = (): unknown => {
    let l = primary();
    while (peek()?.t === "op" && (peek()!.v === "==" || peek()!.v === "!=")) {
      const op = next()!.v; const r = primary();
      l = op === "==" ? norm(l) === norm(r) : norm(l) !== norm(r);
    }
    return l;
  };
  const and = (): unknown => {
    let l = cmp();
    while (peek()?.t === "op" && peek()!.v === "&&") { next(); const r = cmp(); l = truthy(l) ? r : l; }
    return l;
  };
  function or(): unknown {
    let l = and();
    while (peek()?.t === "op" && peek()!.v === "||") { next(); const r = and(); l = truthy(l) ? l : r; }
    return l;
  }
  const value = or();
  if (i !== ts.length) throw new Error(`left over in ${src}`);
  return { value, status };
}

const implied = (ctx: Ctx) => !ctx.cancelled && ctx.needs.every((r) => r === "success");
/** Whether a job with this `if:` runs. */
function runs(cond: string | undefined, ctx: Ctx) {
  if (!cond) return implied(ctx);
  const { value, status } = evaluate(cond, ctx);
  return status ? truthy(value) : truthy(value) && implied(ctx);
}

// --- the `if:`s, read from the files ----------------------------------------------------------------------------------
const jobBlock = (text: string, name: string) => {
  const m = text.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, "m"));
  assert.ok(m, `${name} job present`);
  return m[1]!;
};
// A job's `if:`: one line, or a folded `>-` block.
const jobIf = (block: string) => {
  const one = block.match(/^    if: (?!>-)(.+)$/m);
  if (one) return one[1]!;
  const folded = block.match(/^    if: >-\n((?: {6}.+\n)+)/m);
  assert.ok(folded, "job if present");
  return folded[1]!.split("\n").map((l) => l.trim()).join(" ");
};

// --- planned-out ---------------------------------------------------------------------------------------------------
const plannedBlock = jobBlock(pipeline, "planned-out");
const PLANNED_NEEDS = plannedBlock.match(/^    needs: \[([^\]]*)\]/m)![1]!.split(",").map((s) => s.trim());
const plannedScript = plannedBlock.match(/^      - run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
assert.match(plannedBlock, /^    runs-on: \[self-hosted, quick\]$/m, "on Mini1's quick runner, as done");
assert.doesNotMatch(plannedBlock, /uses: /, "nothing to check out or set up");
assert.doesNotMatch(jobBlock(pipeline, "done"), /planned-out|scripts\/planned/, "done is left as it was");

type Run = { ref?: string; cancelled?: boolean; results?: Record<string, string>; outputs?: Record<string, string> };
function planned(run: Run) {
  const results: Record<string, string> = Object.fromEntries(PLANNED_NEEDS.map((n) => [n, "success"]));
  Object.assign(results, run.results);
  const outputs: Record<string, string> = { api: "false", static: "false", android_beta: "false", mac_beta: "false", win_beta: "false", ...run.outputs };
  const lookup = (path: string) => {
    if (path === "github.ref") return run.ref ?? "refs/heads/main";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(PLANNED_NEEDS.includes(m[1]!), `planned-out reads needs.${m[1]}, which it must list`);
    return m[3] ? (m[1] === "plan" ? outputs[m[3]] ?? "" : "") : results[m[1]!];
  };
  const ctx: Ctx = { lookup, cancelled: !!run.cancelled, needs: PLANNED_NEEDS.map((n) => results[n]!) };
  if (!runs(jobIf(plannedBlock), ctx)) return "skipped";
  const script = plannedScript.replace(/\$\{\{ (.+?) \}\}/g, (_, e) => String(evaluate(e, ctx).value));
  try { execFileSync("sh", ["-c", script], { stdio: "pipe" }); return "success"; } catch { return "failure"; }
}

test("planned-out: a clean main run passes; any check's or the tag's state is not its to read", () => {
  assert.equal(planned({}), "success");
  assert.ok(!PLANNED_NEEDS.some((n) => n.startsWith("check-")), "it waits on no check");
});

test("planned-out: a planned part skipped fails main's run, whatever the checks did (the review's counterexample)", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
  assert.equal(planned({ outputs: { win_beta: "true" }, results: { "desktop-win-arm64": "skipped" } }), "failure");
});

test("planned-out: a part the plan left alone, or one that failed (red already), is not a miss", () => {
  assert.equal(planned({ outputs: { api: "false" }, results: { api: "skipped" } }), "success");
  assert.equal(planned({ outputs: { android_beta: "true" }, results: { android: "failure" } }), "success");
});

test("planned-out: an upstream build failed: it stands aside, as timing's step did", () => {
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "mbui-web": "failure" } }), "skipped");
  assert.equal(planned({ outputs: { api: "true" }, results: { api: "skipped", "natives-build": "cancelled" } }), "skipped");
});

test("planned-out: a branch or a failed plan never runs it; a cancelled run still does, as timing's always() did", () => {
  assert.equal(planned({ ref: "refs/heads/feature" }), "skipped");
  assert.equal(planned({ results: { plan: "failure" } }), "skipped");
  assert.equal(planned({ cancelled: true, outputs: { api: "true" }, results: { api: "skipped" } }), "failure");
});

// --- each part's put ----------------------------------------------------------------------------------------------
// Each client part's release goes out as its own chain ends (put-android, put-mac, put-win, put-win-arm64), never
// waiting for another part; deployed/beta (done) moves only once every client part the plan
// said to release is out (station releases live in beta-station.yml).
const COMMON = ["plan", "api", "static", "monoid-api"];
const PUTS: Record<string, { parts: string[]; chain: string[]; deltas: string[]; planned: string }> = {
  "put-android": { parts: ["android"], chain: ["android"], deltas: ["deltas-android"], planned: "android_beta" },
  "put-mac": { parts: ["desktop"], chain: ["desktop-build", "desktop"], deltas: ["deltas-desktop"], planned: "mac_beta" },
  "put-win": { parts: ["desktop-win"], chain: ["desktop-win"], deltas: ["deltas-desktop-win"], planned: "win_beta" },
  "put-win-arm64": { parts: ["desktop-win-arm64"], chain: ["desktop-win-arm64"], deltas: ["deltas-desktop-win-arm64"], planned: "win_beta" },
};
const PART_JOBS = Object.values(PUTS).flatMap((p) => [...p.chain, ...p.deltas]);
const needsOf = (block: string) =>
  block.match(/^    needs: (.+)$/m)?.[1]?.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim()) ?? [];

function evalWorkflowJob(workflow: string, name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; fork?: boolean; draft?: boolean; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  const block = jobBlock(workflow, name);
  const needs = needsOf(block);
  const all: Record<string, string> = Object.fromEntries(needs.map((n) => [n, "success"]));
  Object.assign(all, results);
  const lookup = (path: string) => {
    if (path === "github.ref") return opts.ref ?? "refs/heads/main";
    if (path === "github.event_name") return opts.event ?? "push";
    if (path === "github.repository_owner") return "AFK-surf";
    if (path === "github.repository") return "AFK-surf/monoid";
    if (path === "github.event.pull_request.head.repo.full_name") return opts.fork ? "fork/monoid" : "AFK-surf/monoid";
    if (path === "github.event.pull_request.draft") return !!opts.draft;
    if (path === "vars.MINI1") return opts.vars?.MINI1 ?? "";
    if (path === "vars.MONOID_CI") return opts.vars?.MONOID_CI ?? "";
    const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
    assert.ok(m, `unmodelled ${path}`);
    assert.ok(needs.includes(m[1]!), `${name} reads needs.${m[1]}, which it must list`);
    return m[3] ? (m[1] === "plan" && all.plan !== "skipped" ? opts.outputs?.[m[3]] ?? (m[3] === "missing_natives" ? "" : "false") : "") : all[m[1]!];
  };
  return runs(jobIf(block), { lookup, cancelled: !!opts.cancelled, needs: needs.map((n) => all[n]!) });
}

function evalJob(name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; fork?: boolean; draft?: boolean; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  return evalWorkflowJob(pipeline, name, results, opts);
}

function evalStationJob(name: string, results: Record<string, string>, opts: { cancelled?: boolean; ref?: string; event?: string; outputs?: Record<string, string>; vars?: Record<string, string> } = {}) {
  return evalWorkflowJob(betaStation, name, results, opts);
}

const pr = { ref: "refs/pull/42/merge", event: "pull_request" };
const queue = { ref: "refs/heads/gh-readonly-queue/main/pr-42", event: "merge_group" };

test("forks and drafts skip every pipeline job, including checks with status functions", () => {
  const jobs = [...pipeline.split("\njobs:\n")[1]!.matchAll(/^  ([\w-]+):$/gm)].map((m) => m[1]!);
  assert.ok(jobs.includes("plan") && jobs.includes("gate"));
  const skipped = Object.fromEntries(jobs.map((name) => [name, "skipped"]));
  for (const opts of [{ ...pr, fork: true }, { ...pr, draft: true }]) {
    for (const job of jobs) assert.equal(evalJob(job, skipped, opts), false, job);
  }
  for (const opts of [pr, queue]) {
    for (const job of ["plan", "check-base", "gate"]) assert.equal(evalJob(job, {}, opts), true, job);
    assert.equal(evalJob("gate", { "check-base": "failure" }, opts), true);
  }
});

test("the queue runs affected Linux suites and platform checks on the combined tree", () => {
  const outputs = { station: "true", api: "true", station_tests: "true", core_tests: "true", check_rust: "true",
    station_host_sessions: "true", pion_scale: "true", cold_start: "true", side_core: "true" };
  for (const job of ["ui-windows", "station-win-arm64", "station-win-arm64-tests", "station-win-arm64-installer", "mac-build"]) {
    assert.equal(evalJob(job, {}, { ...pr, outputs }), false, job);
    assert.equal(evalJob(job, {}, { ...queue, outputs }), true, job);
  }
  for (const job of ["check-linux", "bundle", "check-station", "check-core", "check-rust", "station-host-sessions",
    "pion-scale-gate", "check-cold-start", "check-side-core"]) {
    for (const opts of [pr, queue]) assert.equal(evalJob(job, {}, { ...opts, outputs }), true, job);
  }
  assert.match(jobBlock(pipeline, "desktop-build"), /timeout-minutes: \$\{\{ github\.event_name != 'workflow_dispatch' && 5 \|\| 10 \}\}/);
});

test("main pushes skip checks but a failed or cancelled dispatch check holds deployed/beta", () => {
  const checks = ["check-base", "check-mac", "check-linux", "check-rust", "check-station", "check-core"];
  const skipped = Object.fromEntries(checks.map((name) => [name, "skipped"]));
  const outputs = { check_mac: "true", check_rust: "true", station_tests: "true", core_tests: "true", station: "true", android_beta: "true",
    windows_natives: "true", launcher_windows: "true", station_host_sessions: "true", station_host_macos: "true" };
  for (const job of [...checks, "windows-natives", "launcher-windows", "ui-windows", "station-host-sessions",
    "station-host-macos", "station-host-macos-sessions", "station-host-macos-build"]) {
    assert.equal(evalJob(job, {}, { outputs }), false, job);
    assert.equal(evalJob(job, {}, { event: "workflow_dispatch", outputs }), true, job);
  }
  assert.equal(evalJob("done", skipped, { outputs }), true);
  assert.equal(evalJob("done", { ...skipped, "put-android": "skipped" }, { outputs }), false);
  for (const job of checks) for (const result of ["failure", "cancelled"]) {
    assert.equal(evalJob("done", { [job]: result }, { event: "workflow_dispatch", outputs }), false, job);
    assert.equal(planned({ results: { [job]: result } }), "success");
  }
});

test("put-*: each waits for its own part's chain alone, never for another part's", () => {
  assert.doesNotMatch(pipeline, /^  put:\n/m, "no one put for every part");
  assert.deepEqual([...pipeline.matchAll(/^  (put-[\w-]+):\n/gm)].map((m) => m[1]).sort(), Object.keys(PUTS).sort());
  for (const [name, p] of Object.entries(PUTS)) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.deepEqual(needs.sort(), [...COMMON, ...p.chain, ...p.deltas].sort(), `${name}'s needs`);
    for (const other of PART_JOBS.filter((j) => !p.chain.includes(j) && !p.deltas.includes(j))) {
      assert.ok(!needs.includes(other), `${name} waits for ${other}, another part's`);
    }
  }
});

test("put-*: a part whose own chain succeeded is put though another part is still running, failed or was cut", () => {
  for (const [name, p] of Object.entries(PUTS)) {
    // the others' results are not in its needs at all: what they do (running, failed, cancelled) cannot reach it
    assert.equal(evalJob(name, {}), true, `${name}: its chain succeeded`);
    // its own deltas failing (continue-on-error) or skipped never hold its release back
    for (const d of p.deltas) assert.equal(evalJob(name, { [d]: "failure" }), true, `${name}: ${d} failed`);
    for (const d of p.deltas) assert.equal(evalJob(name, { [d]: "skipped" }), true, `${name}: ${d} skipped`);
    // an API or static not planned is no reason to wait
    assert.equal(evalJob(name, { api: "skipped", static: "skipped", "monoid-api": "skipped" }), true, `${name}: api, static skipped`);
  }
});

test("put-*: its part failed, cut or not built, its API not out, a branch or a cancelled run: not put", () => {
  for (const [name, p] of Object.entries(PUTS)) {
    for (const part of p.parts) for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob(name, { [part]: r }), false, `${name}: ${part} ${r}`);
    assert.equal(evalJob(name, { api: "failure" }), false, `${name}: api failed`);
    assert.equal(evalJob(name, { static: "cancelled" }), false, `${name}: static cut`);
    assert.equal(evalJob(name, { plan: "failure" }), false, `${name}: plan failed`);
    assert.equal(evalJob(name, {}, { ref: "refs/heads/feature" }), false, `${name}: a branch`);
    assert.equal(evalJob(name, {}, { cancelled: true }), false, `${name}: run cancelled`);
  }
});

test("put-*: one definition, told its part; what it downloads is its part's alone, and it drops nothing", () => {
  const steps = [...pipeline.matchAll(/^  (put-[\w-]+):\n[\s\S]*?^    steps: (&put-steps|\*put-steps)$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(steps.map(([n]) => n).sort(), Object.keys(PUTS).sort(), "every put-* takes put-steps");
  assert.equal(steps.filter(([, s]) => s === "&put-steps").length, 1, "defined once");
  // the run artifacts the part jobs upload, and which put-* takes each
  const artifacts: Record<string, string> = {
    "deltas-android-SHA": "put-android", "deltas-desktop-SHA": "put-mac", "deltas-desktop-win-SHA": "put-win", "deltas-desktop-win-arm64-SHA": "put-win-arm64",
    "release-desktop-win-SHA": "put-win", "release-desktop-win-arm64-SHA": "put-win-arm64",
  };
  const uploads = [...pipeline.matchAll(/uses: actions\/upload-artifact@(\S+)\n\s+with: \{ name: "((?:release|deltas)-[^"]+)"/g)];
  const delta = "deltas-${{ env.PART }}-SHA";
  const expected = [...Object.keys(artifacts).filter((name) => name.startsWith("release-")), delta];
  const names = uploads.map(([, version, name]) => {
    assert.equal(version, "v7", `${name} must use actions/upload-artifact@v7`);
    return name!.replace("${{ github.sha }}", "SHA");
  });
  assert.deepEqual(names.sort(), expected.sort(), "upload each release and the client delta declaration");
  const glob = (g: string) => new RegExp(`^${g.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  for (const name of Object.keys(PUTS)) {
    const block = jobBlock(pipeline, name);
    const sha = (v: string) => v.replace("${{ github.sha }}", "SHA").replace(/^''$/, "");
    const deltas = sha(block.match(/^      DELTAS: (.+)$/m)![1]!), releases = sha(block.match(/^      RELEASES: (.+)$/m)![1]!);
    for (const [artifact, owner] of Object.entries(artifacts)) {
      const takes = glob(deltas).test(artifact) || (releases !== "" && glob(releases).test(artifact));
      assert.equal(takes, owner === name, `${name} ${takes ? "takes" : "misses"} ${artifact}`);
    }
    const hand = block.match(/^      HANDED: (.+)$/m)![1]!;
    for (const [other, p] of Object.entries(PUTS)) {
      if (other !== name) for (const j of p.chain) assert.ok(!hand.includes(`needs.${j}.`), `${name} unhands ${j}'s`);
    }
    // a `--failed` rerun after monoid-api failed reruns this put with the builds' old hand keys: nothing of theirs dropped
    assert.doesNotMatch(block, /release-put\.sh --drop|DROP:/, `${name} drops a handover`);
  }
  const putSteps = jobBlock(pipeline, "put-android");
  // its release artifact by exact name: one missing fails the put (a pattern matching none passed, its feed left as it was)
  assert.match(putSteps, /uses: actions\/download-artifact@v8\n\s+with: \{ name: "\$\{\{ env\.RELEASES \}\}", path:/);
  assert.doesNotMatch(putSteps, /env\.PART == 'station'/, "station delta merge moved to beta-station.yml");
  // (without the list release-put.sh deletes the staged copies it took back, inline)
  assert.match(putSteps, /run: STILLFAIL_STAGED_LIST="\$RUNNER_TEMP\/staged-keys" sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"\n/);
});

// A rerun of the run's failed jobs, as GitHub does it: each job that failed or was cancelled, and every job that needs
// one of them, runs again; the rest keep their results and outputs (a build's hand key among them).
test("put-*: a `--failed` rerun after monoid-api failed finds every handover its put unhands", () => {
  const bucket = new Set<string>();
  const hands: Record<string, string> = { android: "hand-a", desktop: "hand-d", "desktop-build": "hand-b" };
  for (const k of Object.values(hands)) bucket.add(k);
  const attempt = (results: Record<string, string>) => {
    for (const [name, p] of Object.entries(PUTS)) {
      if (!evalJob(name, results)) continue;
      const block = jobBlock(pipeline, name);
      const unhand = [...block.match(/^      HANDED: (.+)$/m)![1]!.matchAll(/needs\.([\w-]+)\.outputs\.hand/g)].map((m) => hands[m[1]!]!);
      for (const k of unhand) assert.ok(bucket.has(k), `${name}: ${k} gone on this attempt (--unhand exits 1)`);
      if (/release-put\.sh --drop/.test(block)) for (const k of unhand) bucket.delete(k);
      void p;
    }
  };
  attempt({ "monoid-api": "failure" }); // the puts do not look at monoid-api's result: they go out
  attempt({}); // monoid-api rerun green; every put needs it, so each runs again with the builds' old keys
});

test("put-*: a feed never goes backward between rounds while no superseded main run is run again: every put-* is inside main's one serialized concurrency group", () => {
  assert.match(pipeline, /^concurrency:\n  group: \$\{\{ github\.event_name == 'pull_request' && format\('pipeline-pr-\{0\}', github\.event\.pull_request\.number\) \|\| \(github\.event_name == 'merge_group' && format\('pipeline-mq-\{0\}', github\.ref\) \|\| format\('pipeline-\{0\}', github\.ref\)\) \}\}\n  cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}\n/m,
    "main's runs wait for the one going on, never cancel it");
  for (const name of Object.keys(PUTS)) assert.doesNotMatch(jobBlock(pipeline, name), /^    concurrency:/m, `${name} takes no group of its own`);
  assert.doesNotMatch(after, /release-put\.sh|^  put/m, "no put after the run, outside its group");
  assert.match(pipeline, /provided no superseded main run is ever run again/, "the precondition is said where the puts are");
});

test("done: deployed/beta moves only once every part the plan said to release is out", () => {
  const none = { check_mac: "false", station_tests: "false", core_tests: "false", tui: "false", station: "false", android_beta: "false", mac_beta: "false", win_beta: "false" };
  const all = { ...none, station: "true", android_beta: "true", mac_beta: "true", win_beta: "true" };
  assert.equal(evalJob("done", {}, { outputs: all }), true, "everything out");
  for (const [name, p] of Object.entries(PUTS)) {
    for (const r of ["failure", "cancelled", "skipped"]) assert.equal(evalJob("done", { [name]: r }, { outputs: all }), false, `${p.planned} planned, ${name} ${r}`);
    // a part the plan left alone: neither it nor its put ran
    const others = Object.entries(PUTS).filter(([, q]) => q.planned === p.planned);
    const skipped = Object.fromEntries(others.flatMap(([n, q]) => [...q.chain, n]).map((j) => [j, "skipped"]));
    assert.equal(evalJob("done", skipped, { outputs: { ...all, [p.planned]: "false" } }), true, `${p.planned} not planned`);
  }
  // Windows means both: one architecture out, the other failed, holds the tag
  assert.equal(evalJob("done", { "desktop-win-arm64": "failure", "put-win-arm64": "skipped" }, { outputs: all }), false, "only x64 out");
  assert.equal(evalJob("done", { "desktop-win": "failure", "put-win": "skipped" }, { outputs: all }), false, "only ARM64 out");
  // the reviewer's case: Windows planned, its updater failed, both builds and the put skipped, planned-out skipped too
  assert.equal(evalJob("done", { "desktop-win": "skipped", "desktop-win-arm64": "skipped", "put-win": "skipped", "put-win-arm64": "skipped" }, { outputs: { ...none, win_beta: "true" } }), false,
    "a planned Windows release skipped behind its updater holds the tag");
});

test("changelog follows the client puts: runs only when no client put ran", () => {
  const none = Object.fromEntries(Object.keys(PUTS).map((n) => [n, "skipped"]));
  assert.equal(evalJob("changelog", none), true, "nothing released: the changelog alone");
  for (const name of Object.keys(PUTS)) assert.equal(evalJob("changelog", { ...none, [name]: "success" }), false, `${name} put it`);
});

test("nothing on main's way to a release waits for the natives join job: its four builds are needed directly", () => {
  for (const name of ["natives-store", "done", "planned-out"]) {
    const needs = needsOf(jobBlock(pipeline, name));
    assert.ok(!needs.includes("natives"), `${name} waits for natives`);
    for (const b of ["natives-build-linux", "natives-readers-linux", "natives-build", "natives-linux-readers"]) assert.ok(needs.includes(b), `${name} needs ${b}`);
  }
});

// --- beta-station.yml ------------------------------------------------------------------------------------------------
test("beta-station: serialized main concurrency group, main/dispatch only, no job-level concurrency", () => {
  assert.match(betaStation, /^name: beta-station\n/m);
  assert.match(betaStation, /^on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(betaStation, /^  pull_request:|^  merge_group:/m);
  assert.match(betaStation, /^concurrency:\n  group: beta-station-\$\{\{ github\.ref \}\}\n  cancel-in-progress: false\n/m);
  assert.match(betaStation, /provided no superseded main run is ever run again/);
  assert.doesNotMatch(jobBlock(betaStation, "put-station"), /^    concurrency:/m);
  assert.match(jobBlock(betaStation, "plan"), /refs\/tags\/deployed\/beta-station\^\{commit\}.*refs\/tags\/deployed\/beta\^\{commit\}/);
});

test("beta-station: wait-natives gates station when missing_natives is non-empty", () => {
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "true", missing_natives: "mesh:linux-x64" } }), true);
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "true", missing_natives: "" } }), false);
  assert.equal(evalStationJob("wait-natives", {}, { outputs: { station: "false", missing_natives: "mesh:linux-x64" } }), false);

  assert.equal(evalStationJob("station", { "wait-natives": "success" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("station", { "wait-natives": "failure" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "cancelled" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("station", { "wait-natives": "skipped" }, { ref: "refs/heads/feature", outputs: { station: "true" } }), false);

  const planBlock = jobBlock(betaStation, "plan");
  const allowMatch = planBlock.match(/grep -E '([^']+)'/);
  assert.ok(allowMatch, "plan filters missing_natives with a positive allowlist");
  const allow = new RegExp(allowMatch[1]!);
  for (const spec of [
    "launcher:darwin-arm64", "mesh:linux-x64", "runner:linux-arm64", "rescue:win32-x64",
    "screen:win32-arm64", "screen-linux:linux-x64", "agent-desktop:win32-x64", "helper:darwin-arm64",
    "cli:darwin-arm64", "mar:linux-x64", "pion-reader:darwin-arm64", "station-pion:darwin-arm64",
    "shell-station:linux-x64", "shell-apple-station:darwin-arm64",
  ]) {
    assert.ok(allow.test(spec), `station allowlist must accept ${spec}`);
  }
  for (const spec of [
    "shell:android-arm64", "shell:ios-arm64", "shell:ios-sim-arm64", "ghostty-vt:ios-arm64",
    "iroh-wasm:wasm32", "archive-rs:linux-x64", "pion-harness:linux-x64", "shell-apple:darwin-arm64",
  ]) {
    assert.ok(!allow.test(spec), `station allowlist must exclude ${spec}`);
  }

  const waitBlock = jobBlock(betaStation, "wait-natives");
  assert.doesNotMatch(betaStation, /wait-shell\.sh/, "beta-station must not depend on scripts/wait-shell.sh");
  assert.match(waitBlock, /workflows\/pipeline\.yml\/runs\?branch=main&event=push&per_page=5/);
  assert.match(waitBlock, /workflows\/main-natives-linux\.yml\/runs\?branch=main&per_page=5/);
});

test("beta-station: put-station is independent of client jobs, ignores deltas failure/skip, and drops nothing", () => {
  const putBlock = jobBlock(betaStation, "put-station");
  assert.deepEqual(needsOf(putBlock).sort(), ["deltas-station", "plan", "station"]);
  assert.equal(evalStationJob("put-station", {}), true);
  assert.equal(evalStationJob("put-station", { "deltas-station": "failure" }), true);
  assert.equal(evalStationJob("put-station", { "deltas-station": "skipped" }), true);
  assert.equal(evalStationJob("put-station", { "deltas-station": "cancelled" }), true);
  for (const r of ["failure", "cancelled", "skipped"]) {
    assert.equal(evalStationJob("put-station", { station: r }), false, `station ${r}`);
  }
  assert.equal(evalStationJob("put-station", { plan: "failure" }), false);
  assert.equal(evalStationJob("put-station", {}, { ref: "refs/heads/feature" }), false);
  assert.equal(evalStationJob("put-station", {}, { cancelled: true }), false);

  assert.doesNotMatch(putBlock, /release-put\.sh --drop|DROP:/, "put-station drops no handover");
  assert.match(putBlock, /DELTAS: deltas-station-\*-\$\{\{ github\.sha \}\}/);
  assert.match(putBlock, /node scripts\/release-deltas\.ts --merge "\$RUNNER_TEMP\/release"/);
  assert.match(putBlock, /STILLFAIL_STAGED_LIST="\$RUNNER_TEMP\/staged-keys" sh scripts\/release-put\.sh "\$RUNNER_TEMP\/release"/);
  assert.match(jobBlock(betaStation, "deltas-station"), /uses: actions\/upload-artifact@v7\n\s+with: \{ name: "deltas-\$\{\{ env\.PART \}\}-\$\{\{ github\.sha \}\}"/);
});

test("beta-station: done-station moves deployed/beta-station only when station=true and put-station succeeded, with 404 create", () => {
  assert.equal(evalStationJob("done-station", { "wait-natives": "skipped" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("done-station", { "wait-natives": "success" }, { outputs: { station: "true" } }), true);
  assert.equal(evalStationJob("done-station", { "wait-natives": "skipped" }, { outputs: { station: "false" } }), false);
  assert.equal(evalStationJob("done-station", { "wait-natives": "failure" }, { outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("done-station", { "wait-natives": "cancelled" }, { outputs: { station: "true" } }), false);
  for (const r of ["failure", "cancelled", "skipped"]) {
    assert.equal(evalStationJob("done-station", { station: r }, { outputs: { station: "true" } }), false, `station ${r}`);
    assert.equal(evalStationJob("done-station", { "put-station": r }, { outputs: { station: "true" } }), false, `put-station ${r}`);
  }
  assert.equal(evalStationJob("done-station", {}, { cancelled: true, outputs: { station: "true" } }), false);
  assert.equal(evalStationJob("done-station", {}, { ref: "refs/heads/feature", outputs: { station: "true" } }), false);

  const doneBlock = jobBlock(betaStation, "done-station");
  assert.match(doneBlock, /update_tag_api deployed\/beta-station "\$GITHUB_SHA"/);
  assert.match(doneBlock, /code" = 404.*422/);
  assert.match(doneBlock, /-X POST[\s\S]*\/git\/refs/);
  assert.match(doneBlock, /git tag -f deployed\/beta-station "\$GITHUB_SHA"/);
});

test("beta-station: station-update and planned-out-station gates", () => {
  assert.deepEqual(needsOf(jobBlock(betaStation, "station-update")), ["station", "put-station"]);
  assert.equal(evalStationJob("station-update", {}), true);
  assert.equal(evalStationJob("station-update", { "put-station": "failure" }), false);
  assert.equal(evalStationJob("station-update", { station: "skipped" }), false);
  assert.equal(evalStationJob("station-update", {}, { vars: { MINI1: "off" } }), false);

  const plannedStationBlock = jobBlock(betaStation, "planned-out-station");
  const plannedStationNeeds = needsOf(plannedStationBlock);
  const plannedStationScript = plannedStationBlock.match(/^      - run: \|\n((?: {10}.*\n?)+)/m)![1]!.replace(/^ {10}/gm, "");
  const runPlannedStation = (results: Record<string, string>, outputs: Record<string, string>, opts: { ref?: string; cancelled?: boolean } = {}) => {
    const all: Record<string, string> = Object.fromEntries(plannedStationNeeds.map((n) => [n, "success"]));
    Object.assign(all, results);
    const lookup = (path: string) => {
      if (path === "github.ref") return opts.ref ?? "refs/heads/main";
      const m = path.match(/^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/);
      assert.ok(m, `unmodelled ${path}`);
      return m[3] ? (m[1] === "plan" ? outputs[m[3]] ?? "false" : "") : all[m[1]!];
    };
    const ctx: Ctx = { lookup, cancelled: !!opts.cancelled, needs: plannedStationNeeds.map((n) => all[n]!) };
    if (!runs(jobIf(plannedStationBlock), ctx)) return "skipped";
    const script = plannedStationScript.replace(/\$\{\{ (.+?) \}\}/g, (_, e) => String(evaluate(e, ctx).value));
    try { execFileSync("sh", ["-c", script], { stdio: "pipe" }); return "success"; } catch { return "failure"; }
  };
  assert.equal(runPlannedStation({ "wait-natives": "skipped" }, { station: "true" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "skipped" }, { station: "true" }), "failure");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "skipped" }, { station: "false" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "skipped", station: "failure" }, { station: "true" }), "success");
  assert.equal(runPlannedStation({ "wait-natives": "failure", station: "skipped" }, { station: "true" }), "skipped");
  assert.equal(runPlannedStation({ "wait-natives": "cancelled", station: "skipped" }, { station: "true" }), "skipped");
});

// --- pipeline-after ----------------------------------------------------------------------------------------------------
type Event = { branch?: string; repo?: string; event?: string; conclusion?: string; released?: "true" | "false" | "error" };

assert.match(after, /^on:\n  workflow_run:\n    workflows: \[pipeline, beta-station\]\n    types: \[completed\]\n    branches: \[main\]\n/m,
  "the trigger itself is limited to main (branch filters match exactly; expressions ignore case)");

function pipelineAfter(e: Event) {
  const branch = e.branch ?? "main";
  // `branches: [main]` on the trigger: a run of any other branch, `Main` too, starts nothing.
  if (branch !== "main") return { started: false, timing: false, released: false, production: false };
  const payload: Record<string, string> = {
    "github.event.workflow_run.head_branch": branch,
    "github.event.workflow_run.head_repository.full_name": e.repo ?? "AFK-surf/monoid",
    "github.repository": "AFK-surf/monoid",
    "github.event.workflow_run.event": e.event ?? "push",
    "github.event.workflow_run.conclusion": e.conclusion ?? "success",
  };
  const lookup = (outs: Record<string, string>) => (path: string) => {
    if (path in payload) return payload[path];
    if (path === "needs.released.outputs.released") return outs.released ?? "";
    throw new Error(`unmodelled ${path}`);
  };
  // This workflow's own run is never cancelled by a later one (cancel-in-progress: false).
  const timing = runs(jobIf(jobBlock(after, "timing")), { cancelled: false, needs: [], lookup: lookup({}) });
  const released = runs(jobIf(jobBlock(after, "released")), { cancelled: false, needs: [], lookup: lookup({}) });
  const prune = jobBlock(after, "release-prune");
  assert.match(prune, /^    needs: released\n/m);
  assert.match(prune, /^    environment: production\n/m);
  assert.doesNotMatch(jobBlock(after, "released"), /environment:/, "the released read is outside production");
  // released's result as release-prune's needs see it: skipped when it did not run, failure when the read failed.
  const result = !released ? "skipped" : e.released === "error" ? "failure" : "success";
  const outs = result === "success" ? { released: e.released ?? "true" } : {};
  const production = runs(jobIf(prune), { cancelled: false, needs: [result], lookup: lookup(outs) });
  return { started: true, timing, released, production };
}

test("pipeline-after: main's run with a release prunes it and reports its timing", () => {
  assert.deepEqual(pipelineAfter({}), { started: true, timing: true, released: true, production: true });
  assert.deepEqual(pipelineAfter({ event: "workflow_dispatch" }), { started: true, timing: true, released: true, production: true });
});

test("pipeline-after: another job failed but put succeeded: still pruned", () => {
  assert.equal(pipelineAfter({ conclusion: "failure" }).production, true);
});

test("pipeline-after: nothing released: production is never entered", () => {
  assert.deepEqual(pipelineAfter({ released: "false" }), { started: true, timing: true, released: true, production: false });
});

test("pipeline-after: reading the jobs failed: red, never a green skip into or past production", () => {
  assert.equal(pipelineAfter({ released: "error" }).production, false);
  assert.match(jobBlock(after, "released"), /released=\$\(node scripts\/ci-time\.ts "\$RUN_ID" "\$RUN_ATTEMPT" --released\)\n\s+case "\$released" in true\|false\) ;; \*\) .*exit 1 ;; esac/,
    "the read's failure or a stray answer fails the job before any output is written");
});

test("pipeline-after: a cancelled run prunes nothing but is still timed", () => {
  assert.deepEqual(pipelineAfter({ conclusion: "cancelled" }), { started: true, timing: true, released: false, production: false });
});

test("pipeline-after: a branch, a main look-alike, a fork, a pull request: nothing in production", () => {
  for (const e of [{ branch: "feature" }, { branch: "Main" }, { branch: "MAIN" }] as Event[]) {
    assert.deepEqual(pipelineAfter(e), { started: false, timing: false, released: false, production: false }, JSON.stringify(e));
  }
  assert.deepEqual(pipelineAfter({ repo: "someone/monoid" }), { started: true, timing: false, released: false, production: false });
  assert.deepEqual(pipelineAfter({ event: "pull_request" }), { started: true, timing: false, released: false, production: false });
});

test("the evaluator reads GitHub's rules: case-blind ==, implied success() over needs, contains over fromJSON", () => {
  const ctx: Ctx = { lookup: (p) => ({ "a.b": "Main", "n.r": "skipped" } as Record<string, string>)[p], cancelled: false, needs: ["success"] };
  assert.equal(evaluate("a.b == 'main'", ctx).value, true);
  assert.equal(evaluate(`contains(fromJSON('["success","skipped"]'), n.r)`, ctx).value, true);
  assert.equal(runs("true", { ...ctx, needs: ["failure"] }), false);
  assert.equal(runs("true", { ...ctx, needs: ["skipped"] }), false);
  assert.equal(runs("always() && true", { ...ctx, needs: ["failure"] }), true);
  assert.equal(runs("true", { ...ctx, cancelled: true }), false);
  assert.equal(runs("always() && true", { ...ctx, cancelled: true }), true);
});

// --- the Pion builders' git credentials, and the waits and budgets cut by run time -----------------------------------
const mainNatives = readFileSync(new URL("../.github/workflows/main-natives-linux.yml", import.meta.url), "utf8");
const stationMain = readFileSync(new URL("../.github/workflows/pion-station-main.yml", import.meta.url), "utf8");
const stable = readFileSync(new URL("../.github/workflows/stable.yml", import.meta.url), "utf8");
const pionStation = readFileSync(new URL("../.github/workflows/pion-station.yml", import.meta.url), "utf8");
const PION_TOKEN_ENV = "PION_TOKEN: ${{ secrets.PION_TOKEN }}";
// Each step of a block running `native.ts ensure`, its own lines (a step starts at `      - `).
const ensureSteps = (block: string) => block.split(/^(?=      - )/m).filter((s) => /node scripts\/native\.ts ensure/.test(s));
const jobNames = (text: string) => [...text.matchAll(/^  ([\w-]+):\n/gm)].map((m) => m[1]!);

test("natives: every job that may build pion-reader, station-pion, cli or pion-harness gives its ensure PION_TOKEN", () => {
  // (a cold pion.lock checkout of the private darkskygit/precomp2 is refused anonymously with HTTP 403: run 49125458235)
  const builders: Record<string, [string, string[]]> = {
    "pipeline.yml": [pipeline, [
      "natives-build-linux", "natives-readers-linux", "natives-mac", "natives-mac-reader", "natives-mac-station-pion",
      "natives-mac-main",
    ]],
    "main-natives-linux.yml": [mainNatives, [
      "publish", "publish-readers", "publish-mac", "publish-mac-reader", "publish-mac-station-pion",
    ]],
    // (stable builds with the release's native.ts: the token reaches the builders once the release has this one)
    "stable.yml": [stable, ["station-natives-linux", "station-natives-mac"]],
    "pion-station.yml": [pionStation, ["gate-natives"]],
  };
  // What builds none of them: Rust alone, or only fetches what a natives job published.
  const others = new Set([
    "natives-mac-shell-station", "publish-mac-shell-station",
    "station-host-sessions", "station-host-macos", "station-host-macos-sessions", "station-host-macos-build",
  ]);
  // Jobs sharing an anchored step list (`steps: *…`) are checked through the job holding the anchor.
  const aliases: Record<string, string> = {
    "natives-build": "hosted-build-steps", "natives-linux-readers": "hosted-reader-steps",
    "natives-win-reader": "hosted-reader-steps", "natives-win-reader-main": "hosted-reader-steps",
    "natives-harness": "hosted-reader-steps",
    "station-natives-linux-arm64": "station-natives-linux-steps", "station-natives-win": "station-natives-linux-steps",
    "station-natives-win-arm64": "station-natives-linux-steps",
  };
  for (const [file, [text, jobs]] of Object.entries(builders)) {
    for (const job of jobs) {
      const steps = ensureSteps(jobBlock(text, job));
      assert.ok(steps.length > 0, `${file} ${job} runs native.ts ensure`);
      for (const step of steps) assert.ok(step.includes(PION_TOKEN_ENV), `${file} ${job}: its ensure step's env has PION_TOKEN`);
    }
    for (const job of jobNames(text)) {
      const block = jobBlock(text, job);
      const alias = block.match(/^    steps: \*([\w-]+)$/m)?.[1];
      if (alias) {
        const holder = jobNames(text).find((j) => new RegExp(`^    steps: &${alias}$`, "m").test(jobBlock(text, j)));
        assert.ok(holder, `${file} ${job}: the anchor ${alias} is in this file`);
        if (ensureSteps(jobBlock(text, holder)).length > 0) {
          assert.equal(aliases[job], alias, `${file} ${job}: its shared steps run native.ts ensure, so are known here`);
        }
        continue;
      }
      if (ensureSteps(block).length === 0 || jobs.includes(job)) continue;
      assert.ok(others.has(job), `${file} ${job} runs native.ts ensure: list it with the Pion builders (PION_TOKEN) or as building none`);
    }
  }
  assert.match(jobBlock(pipeline, "natives-build-linux"), /^    steps: &hosted-build-steps$/m);
  assert.match(jobBlock(pipeline, "natives-readers-linux"), /^    steps: &hosted-reader-steps$/m);
  assert.match(jobBlock(stable, "station-natives-linux"), /^    steps: &station-natives-linux-steps$/m);
});

test("beta-station: wait-natives waits out a cold publisher: 12 minutes, its deadline 695 s, still failing fast", () => {
  const wait = jobBlock(betaStation, "wait-natives");
  assert.match(wait, /^    timeout-minutes: 12$/m);
  assert.match(wait, /echo "JOB_END=\$\(\( \$\(date \+%s\) \+ 695 \)\)" >> "\$GITHUB_ENV"/);
  assert.ok(695 <= 12 * 60 - 5 - 10, "the deadline ends before the runner cuts the job");
  assert.match(wait, /grace=30/);
  assert.match(wait, /if \[ "\$pipe_active" = 0 \] && \[ "\$mn_active" = 0 \]; then/);
  const timeouts = readFileSync(new URL("../scripts/ci-timeouts.py", import.meta.url), "utf8");
  assert.match(timeouts, /^    \("beta-station\.yml", "wait-natives"\): 12,$/m);
});

test("station-host-macos-build saves its CAS with 35 s left, as its 25 s reserve and ~10 s upload need", () => {
  const build = jobBlock(pipeline, "station-host-macos-build");
  const budget = build.split(/^(?=      - )/m).find((s) => s.includes("id: cas-save-budget"));
  assert.ok(budget, "cas-save-budget step present");
  assert.match(budget, /if \[ "\$left" -ge 35 \]; then/);
  assert.match(budget, /35s needed/);
  assert.doesNotMatch(budget, /\b75\b/);
  assert.match(build, /slot: pipeline-station-host-macos-build, .*reserve: '25' \}/);
});

test("pion-station-main: station-host-sessions and station-host-upkeep run every host_upkeep suite, each once", () => {
  const sessions = jobBlock(stationMain, "station-host-sessions");
  const upkeep = jobBlock(stationMain, "station-host-upkeep");
  const gate = "needs.pion-main-unit.outputs.host_upkeep == 'true'";
  assert.ok(sessions.includes(gate) && upkeep.includes(gate), "both run under the plan's host_upkeep");
  assert.match(sessions, /^    needs: \[pion-main-unit, wait-shell\]$/m);
  assert.match(upkeep, /^    needs: \[pion-main-unit, wait-shell\]$/m);
  const suites: [string, RegExp][] = [
    ["hub_rig", /pionc build pion\/station-host\/tests\/hub_rig /],
    ["host_mesh unit", /pionc test --json --package host_mesh pion\/station-host/],
    ["host_connects unit", /pionc test --json --package host_connects pion\/station-host/],
    ["host_upkeep contract", /pionc build pion\/station-host\/host_upkeep\/tests\/contract /],
    ["host_upkeep integration", /node pion\/station-host\/host_upkeep\/tests\/integration\.mjs /],
    ["replica_heap_bounded", /node pion\/station-host\/host_upkeep\/tests\/replica_heap_bounded\.mjs /],
    ["vault rebox", /pionc run pion\/station-host\/host_vault\/tests -- "\$rebox_db" rebox/],
    ["vault feature6", /pionc run pion\/station-host\/host_vault\/tests -- "\$f6_dir" feature6/],
    ["runtime", /pionc run pion\/station-host\/tests\/runtime /],
    ["streams", /pionc run pion\/station-host\/tests\/streams /],
    ["plugins", /pionc run pion\/station-host\/host_plugins\/tests /],
    ["host_upkeep unit", /pionc test --json --package host_upkeep pion\/station-host/],
    ["connects", /pionc build pion\/station-host\/host_connects\/tests /],
    ["devices", /pionc run pion\/station-host\/host_devices\/tests\/integration /],
    ["mesh presence tools", /pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/],
  ];
  const count = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l)).length;
  for (const [name, re] of suites) {
    assert.equal(count(sessions, re) + count(upkeep, re), 1, `${name} runs in exactly one of the two jobs`);
  }
  for (const flag of ["--core-only --without-comma-ws", "--linux-desktop-media", "--comma-ws", "--tail-only", "--read-lane-only"]) {
    assert.equal(count(upkeep, new RegExp(`"\\$hc_bin" ${flag}( |$)`)), 1, `host_connects tests ${flag} in station-host-upkeep`);
  }
  // station-host-upkeep compiles two things at once at most beside its host_upkeep unit tests' (four cores): the
  // host_upkeep contract and the vault, runtime, streams, plugins, devices and mesh contracts are station-host-sessions'.
  for (const re of [/pionc build pion\/station-host\/host_upkeep\/tests\/contract /, /pionc run pion\/station-host\/host_vault\/tests /,
    /pionc run pion\/station-host\/tests\/runtime /, /pionc run pion\/station-host\/tests\/streams /, /pionc run pion\/station-host\/host_plugins\/tests /,
    /pionc run pion\/station-host\/host_devices\/tests\/integration /, /pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/]) {
    assert.ok(count(sessions, re) > 0, `${re} in station-host-sessions`);
  }
  // The host_mesh unit tests run in station-host-sessions after the mesh contract, on the CAS it filled;
  // the host_connects unit tests in station-host-upkeep after the host_connects tests built, on the CAS they filled
  // there: neither job compiles more than two things at once.
  const meshUnit = /pionc test --json --package host_mesh pion\/station-host/;
  const connectsUnit = /pionc test --json --package host_connects pion\/station-host/;
  assert.equal(count(upkeep, meshUnit), 0, "host_mesh unit tests are not station-host-upkeep's");
  assert.equal(count(sessions, connectsUnit), 0, "host_connects unit tests are not station-host-sessions'");
  const meshAt = sessions.search(/pionc run pion\/station-host\/host_mesh\/integration -- --presence-tools/);
  assert.ok(meshAt >= 0 && sessions.search(meshUnit) > meshAt, "host_mesh unit tests run after the mesh contract");
  // The mesh contract and the host_mesh unit tests take hub_rig's lane once it no longer builds (written after hub_rig's
  // build and before the host_upkeep contract's lane), not the tail of the vault..devices contracts one after another.
  const hubRigBuilt = sessions.search(/pionc build pion\/station-host\/tests\/hub_rig /);
  const upkeepBuilt = sessions.search(/pionc build pion\/station-host\/host_upkeep\/tests\/contract /);
  for (const [name, at] of [["mesh contract", meshAt], ["host_mesh unit tests", sessions.search(meshUnit)]] as const) {
    assert.ok(hubRigBuilt >= 0 && at > hubRigBuilt && at < upkeepBuilt, `${name} in hub_rig's lane`);
  }
  const devicesAt = sessions.search(/pionc run pion\/station-host\/host_devices\/tests\/integration /);
  assert.ok(devicesAt > upkeepBuilt, "the vault..devices contracts stay in the host_upkeep contract's lane");
  const hcBuilt = upkeep.search(/pionc build pion\/station-host\/host_connects\/tests /);
  assert.ok(hcBuilt >= 0 && upkeep.search(connectsUnit) > hcBuilt, "host_connects unit tests run after the host_connects tests built");
  assert.match(sessions, /archive-rs:linux-x64/);
  assert.match(sessions, /echo "ARCHIVE_RS=\$\(node scripts\/native\.ts file archive-rs linux-x64\)" >> "\$GITHUB_ENV"/);
  // The Node suites never see PION_TOKEN or the git credentials the Pion builds are given.
  for (const m of sessions.matchAll(/node pion\/station-host\/host_upkeep\/tests\/\S+\.mjs/g)) {
    const before = sessions.slice(Math.max(0, m.index! - 200), m.index!);
    assert.match(before, /env -u PION_TOKEN -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 \\\n\s+bash scripts\/with-timeout\.sh "\$deadline" $/);
  }
});
