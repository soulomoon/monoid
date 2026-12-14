// Jobs fenced in memory-capped cgroup scopes (src/jobs/linux-cgroup.ts): the ceiling's formula and its overrides, all
// the jobs' ceiling together (their slice's) and each way back to scopes alone, the probe's every way out, the station's own oom_score_adj, and the leader's shell run for real under a stand-in for
// systemd-run (one that runs the command, one that fails before it): the job runs once, its exit code passed on, its
// group the leader's, and stopped by it whole (jobs.ts `stop`).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PROBE_WORD } from "../src/jobs/agent-scope.ts";
import { Jobs, WRAPPER } from "../src/jobs/jobs.ts";
import {
  FENCE, type Fence, JOB_OOM_SCORE, JOBS_SLICE, LIMIT_ALIGN, jobsLimit, killedNote, PROBE_SCRIPT, SLICE_PROBE_SCRIPT, fencedShell, lowerOomScore, memoryLimits,
  probeFence, type ProbeIo, scopeArgv, sliceArgs,
} from "../src/jobs/linux-cgroup.ts";
import { OOM_FIRST } from "../src/jobs/memory.ts";
import { groupAlive } from "../src/ops/group.ts";
import { WINDOWS } from "../src/platform/index.ts";
import { Store } from "../src/store/store.ts";
import { killGroups } from "./kill-groups.ts";

const GiB = 1024 ** 3;
const dirs: string[] = [];
const all: Jobs[] = [];
const stores: Store[] = [];
after(async () => {
  for (const j of all) {
    await j.shutdown().catch(() => undefined);
    await killGroups(j.store.listJobs(null).map((job) => job.pgid));
  }
  for (const s of stores) s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "cgroup-"));
  dirs.push(dir);
  return dir;
};

/// A stand-in for systemd-run: `ok` runs what follows `--` in its own process (as --scope execs it), else fails as
/// systemd-run does without a bus, before running anything.
function standIn(dir: string, ok: boolean): string {
  const path = join(dir, ok ? "systemd-run-ok" : "systemd-run-fails");
  writeFileSync(path, ok
    ? `#!/bin/sh\necho scoped >>'${join(dir, "scoped")}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`
    : `#!/bin/sh\necho "Failed to connect to user scope bus" >&2\nexit 1\n`);
  chmodSync(path, 0o755);
  return path;
}

const fenceOf = (systemdRun: string, total: number | null = null): Fence =>
  ({ argv: [systemdRun, "--user", "--scope", ...(total !== null ? [`--slice=${JOBS_SLICE}`] : []), "--"], limits: { max: GiB, high: null }, total });

/// The job's shell as jobs.ts `spawn` makes it.
const jobShell = (command: string, exit: string, log: string): [string, string[]] =>
  ["/bin/sh", ["-c", `exec >>"$3" 2>&1; ${WRAPPER}`, "stillfail-job", command, exit, log]];

/// Runs `[program, args]` as jobs.ts does (a group of its own), to its end: its exit code and pid.
function runGrouped([program, args]: [string, string[]], cwd: string): Promise<{ code: number | null; pid: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, pid: child.pid! }));
  });
}

describe("the memory ceiling", () => {
  const swap = 8 * GiB;

  test("leaves the machine max(4 GiB, a quarter), 1 GiB at least; throttled from 85% only with swap for the rest", () => {
    assert.deepEqual(memoryLimits(16 * GiB, {}, swap), { max: 12 * GiB, high: (12 * GiB * 85) / 100 - ((12 * GiB * 85) / 100) % LIMIT_ALIGN });
    assert.deepEqual(memoryLimits(16 * GiB, {}, 0), { max: 12 * GiB, high: null });
    // (swap that cannot hold what lies between MemoryHigh and MemoryMax: a job held at MemoryHigh would stay there)
    assert.equal(memoryLimits(16 * GiB, {}, GiB)!.high, null);
    assert.notEqual(memoryLimits(16 * GiB, {}, 2 * GiB)!.high, null);
    assert.equal(memoryLimits(64 * GiB, {}, swap)!.max, 48 * GiB);
    assert.equal(memoryLimits(8 * GiB, {}, swap)!.max, 4 * GiB);
    assert.equal(memoryLimits(4 * GiB, {}, swap)!.max, GiB);
    assert.equal(memoryLimits(2 * GiB, {}, swap)!.max, GiB);
  });

  test("in whole pages of any size the kernel has, on a machine of pages not a multiple of 4", () => {
    // (os.totalmem() of a 21 GiB machine: 5508158 pages of 4 KiB; a quarter of it is not a whole page)
    const total = 22561415168;
    const limits = memoryLimits(total, {}, 64 * GiB)!;
    assert.equal(limits.max, 16921061376 - (16921061376 % LIMIT_ALIGN));
    assert.equal(limits.max % LIMIT_ALIGN, 0);
    assert.equal(limits.high! % LIMIT_ALIGN, 0);
    assert.equal(limits.high, Math.floor((limits.max * 85) / 100) - (Math.floor((limits.max * 85) / 100) % LIMIT_ALIGN));
  });

  test("STILLFAIL_JOB_MEMORY_LIMIT_BYTES sets it as it is, 0 turns it off, anything else is not taken", () => {
    assert.deepEqual(memoryLimits(16 * GiB, { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: "2000000000" }, swap), { max: 2e9, high: 1699938304 });
    assert.equal(memoryLimits(16 * GiB, { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: "0" }, swap), null);
    for (const bad of ["", "-1", "1.5", "2G", "x"]) assert.equal(memoryLimits(16 * GiB, { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: bad }, swap)!.max, 12 * GiB, bad);
  });

  test("the scope's arguments", () => {
    assert.deepEqual(scopeArgv("/usr/bin/systemd-run", { max: 100, high: 85 }), [
      "/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect",
      "-p", "MemoryMax=100", "-p", "MemoryHigh=85", "-p", "OOMPolicy=kill", "--",
    ]);
    assert.deepEqual(scopeArgv("/sr", { max: 100, high: null }), ["/sr", "--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=100", "-p", "OOMPolicy=kill", "--"]);
    assert.deepEqual(scopeArgv("/sr", { max: 100, high: null }, true), [
      "/sr", "--user", "--scope", "--quiet", "--collect", "--slice=stillfail-jobs.slice", "-p", "MemoryMax=100", "-p", "OOMPolicy=kill", "--",
    ]);
    assert.deepEqual(scopeArgv("/sr", { max: 100, high: null }, true, true), [
      "/sr", "--user", "--scope", "--quiet", "--collect", "--slice=stillfail-jobs.slice", "-p", "MemoryMax=100", "-p", "OOMPolicy=kill",
      "--expand-environment=no", "--",
    ]);
  });

  test("all the jobs' together: what the machine leaves, never under one job's own; its override as it is, 0 none", () => {
    assert.equal(jobsLimit(16 * GiB, {}, 12 * GiB), 12 * GiB);
    assert.equal(jobsLimit(16 * GiB, {}, GiB), 12 * GiB, "a job's lower ceiling leaves all the jobs' where it was");
    assert.equal(jobsLimit(16 * GiB, {}, 14 * GiB), 14 * GiB, "a job's ceiling set over it is kept");
    assert.equal(jobsLimit(22561415168, {}, GiB)! % LIMIT_ALIGN, 0);
    assert.equal(jobsLimit(16 * GiB, { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "300000000" }, GiB), 3e8);
    assert.equal(jobsLimit(16 * GiB, { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "0" }, GiB), null);
    for (const bad of ["", "-1", "1.5", "2G", "x"]) assert.equal(jobsLimit(16 * GiB, { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: bad }, GiB), 12 * GiB, bad);
    assert.deepEqual(sliceArgs(3e8), ["--user", "set-property", "--runtime", "stillfail-jobs.slice", "MemoryMax=300000000"]);
  });

  test("the killed note names all the jobs' ceiling where they have one", () => {
    assert.match(killedNote({ max: GiB, high: null }), /this job's memory ceiling of 1024 MiB$/);
    assert.match(killedNote({ max: GiB, high: null }, 3 * GiB), /this job's memory ceiling of 1024 MiB or at all jobs' together of 3072 MiB$/);
  });

  test("the Pion station's leader script is this one, byte for byte", () => {
    const source = readFileSync(join(import.meta.dirname, "../../pion/station-main/packages/station_jobs/src/job_fence.pion"), "utf8");
    const decl = /pub let JOB_FENCE : String = ([\s\S]*?)\n\n/.exec(source)![1]!;
    const literals = [...decl.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
    assert.equal(literals.join(""), FENCE);
    assert.equal(/pub let JOBS_SLICE : String = "([^"]*)"/.exec(source)![1], JOBS_SLICE);
    const sliceProbe = /pub let JOB_SLICE_PROBE_SCRIPT : String = "((?:[^"\\]|\\.)*)"/.exec(source)![1]!;
    assert.equal(JSON.parse(`"${sliceProbe}"`), SLICE_PROBE_SCRIPT);
    const probe = /pub let JOB_PROBE_SCRIPT : String = "((?:[^"\\]|\\.)*)"/.exec(source)![1]!;
    assert.equal(JSON.parse(`"${probe}"`), PROBE_SCRIPT);
  });

  test("a job starts as likely to be taken by the OOM killer as the memory watch makes it", () => {
    assert.equal(JOB_OOM_SCORE, OOM_FIRST);
    assert.ok(FENCE.startsWith(`{ echo ${OOM_FIRST} >/proc/self/oom_score_adj; }`));
  });
});

describe("the probe", () => {
  /// A machine of 16 GiB whose user manager does all it is asked; `slice`: what the slice's memory.max reads back
  /// (default: as set), `own`: the probe scope's. `systemd`: its systemd-run, "258" (the default: takes
  /// --expand-environment=no, expands the scope's words without it), "old" (before 254: refuses it, expands nothing) or
  /// "odd" (refuses it and expands).
  const io = (over: Partial<ProbeIo> & { slice?: string; own?: string; systemd?: "258" | "old" | "odd" } = {}): ProbeIo & { asked: string[][] } => {
    const asked: string[][] = [];
    let set = "max";
    return {
      asked,
      os: "linux", env: {}, total: () => 16 * GiB, swapBytes: async () => 8 * GiB,
      find: async (name) => `/usr/bin/${name}`,
      run: async (program, args) => {
        asked.push([program, ...args]);
        if (program === "/usr/bin/systemctl") {
          set = args.at(-1)!.replace("MemoryMax=", "");
          return "";
        }
        const systemd = over.systemd ?? "258";
        const keep = args.includes("--expand-environment=no");
        if (keep && systemd !== "258") throw new Error("systemd-run: unrecognized option '--expand-environment=no'");
        const word = !keep && systemd !== "old" ? "/home/u" : args.at(-1)!;
        const own = over.own ?? /MemoryMax=(\d+)/.exec(args.join(" "))![1]!;
        return args.at(-3) === SLICE_PROBE_SCRIPT ? `${word}\n${own}\n${over.slice ?? set}\n` : `${word}\n${own}\n`;
      },
      ...over,
    };
  };
  const limits = memoryLimits(16 * GiB, {}, 8 * GiB)!;

  test("fences in the slice where a probe scope reads back its memory.max and the slice's", async () => {
    const i = io();
    const { fence, alone } = await probeFence(i);
    assert.deepEqual(fence, { argv: scopeArgv("/usr/bin/systemd-run", limits, true, true), limits, total: 12 * GiB });
    assert.equal(alone, "");
    assert.ok(fence!.argv.includes("--slice=stillfail-jobs.slice"));
    assert.deepEqual(i.asked, [["/usr/bin/systemctl", ...sliceArgs(12 * GiB)], [...fence!.argv, "/bin/sh", "-c", SLICE_PROBE_SCRIPT, "_", PROBE_WORD]]);
  });

  test("the slice's ceiling is its own override, a job's its own", async () => {
    const env = { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: "262144000", STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "314572800" };
    const i = io({ env });
    const { fence } = await probeFence(i);
    assert.deepEqual([fence!.limits.max, fence!.total], [262144000, 314572800]);
    assert.deepEqual(i.asked[0], ["/usr/bin/systemctl", "--user", "set-property", "--runtime", "stillfail-jobs.slice", "MemoryMax=314572800"]);
  });

  test("falls back to each job's own scope, outside the slice, where the slice cannot hold them; said why", async () => {
    const failing = (what: string): ProbeIo["run"] => async (program, args) => {
      if (program.endsWith(what) && (what === "systemctl" || args.includes(`--slice=${JOBS_SLICE}`))) throw new Error(`Failed: ${what}\nmore`);
      return `${PROBE_WORD}\n${12 * GiB}\n`;
    };
    const cases: [Parameters<typeof io>[0], RegExp][] = [
      [{ env: { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "0" } }, /^STILLFAIL_JOBS_MEMORY_LIMIT_BYTES=0$/],
      [{ find: async (name) => (name === "systemctl" ? null : `/usr/bin/${name}`) }, /^no systemctl$/],
      // (set-property refused: no such property for this manager, its bus gone)
      [{ run: failing("systemctl") }, /^Failed: systemctl$/],
      // (the scope not made in the slice)
      [{ run: failing("systemd-run") }, /^Failed: systemd-run$/],
      // (the slice's memory.max not what was set: the property not applied, or the scope not put in the slice)
      [{ slice: "max" }, /slice's memory.max not as set \(\d+ max\)/],
      [{ slice: String(6 * GiB) }, /not as set/],
      [{ slice: "" }, /not as set/],
    ];
    for (const [over, why] of cases) {
      const i = io(over);
      const said = await probeFence(i);
      assert.deepEqual(said.fence, { argv: scopeArgv("/usr/bin/systemd-run", limits, false, true), limits, total: null }, String(why));
      assert.ok(!said.fence!.argv.some((a) => a.startsWith("--slice")), "no slice in a job's arguments");
      assert.match(said.alone, why);
      assert.equal(said.why, "");
    }
    // (the slice never asked for where it is turned off)
    const off = io({ env: { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "0" } });
    await probeFence(off);
    assert.deepEqual(off.asked, [[...scopeArgv("/usr/bin/systemd-run", limits, false, true), "/bin/sh", "-c", PROBE_SCRIPT, "_", PROBE_WORD]]);
  });

  test("takes memory.max as the kernel keeps it, rounded down to its page", async () => {
    const env = { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: "2000000000", STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "0" };
    // (the kernel's 4 KiB page: 2000000000 kept as 1999998976; 64 KiB: 1999962112)
    for (const kept of ["1999998976", "1999962112", "2000000000"]) {
      const { fence, why } = await probeFence(io({ env, own: kept }));
      assert.equal(fence?.limits.max, 2e9, `${kept}: ${why}`);
      const sliced = await probeFence(io({ env: { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "2000000000" }, slice: kept }));
      assert.equal(sliced.fence?.total, 2e9, `the slice's ${kept}: ${sliced.alone}`);
    }
    for (const kept of ["1999934464", "2000065536", "0", "-1", "max", "1e9", " "]) {
      const { fence, why } = await probeFence(io({ env, own: kept }));
      assert.equal(fence, null, kept);
      assert.match(why, /not delegated/);
    }
  });

  test("keeps the scope's words as given: with --expand-environment=no, else by a systemd-run that expands nothing, never expanded", async () => {
    // (systemd 258 on: the probe and every job with --expand-environment=no, in the slice and alone)
    for (const env of [{}, { STILLFAIL_JOBS_MEMORY_LIMIT_BYTES: "0" }]) {
      const { fence, why } = await probeFence(io({ env }));
      assert.ok(fence?.argv.includes("--expand-environment=no"), why);
      assert.equal(fence!.argv.at(-1), "--");
    }
    // (before 254: refused, and asked again without it)
    const old = io({ systemd: "old" });
    const { fence, why } = await probeFence(old);
    assert.deepEqual(fence, { argv: scopeArgv("/usr/bin/systemd-run", limits, true, false), limits, total: 12 * GiB }, why);
    assert.deepEqual(old.asked.slice(1).map((a) => a.includes("--expand-environment=no")), [true, false]);
    // (refused and still expanding: no fence, said why)
    const odd = await probeFence(io({ systemd: "odd" }));
    assert.equal(odd.fence, null);
    assert.equal(odd.why, `systemd-run changed the scope's words: ${PROBE_WORD} came as "/home/u"`);
    assert.equal(odd.alone, "");
  });

  test("sets no MemoryHigh on a machine without swap, and none on the slice ever", async () => {
    const { fence } = await probeFence(io({ swapBytes: async () => 0 }));
    assert.deepEqual(fence!.limits, { max: 12 * GiB, high: null });
    assert.ok(!fence!.argv.some((a) => a.startsWith("MemoryHigh=")));
    const swapped = io();
    await probeFence(swapped);
    assert.ok(!swapped.asked[0]!.some((a) => a.includes("MemoryHigh")), "the slice's property is MemoryMax alone");
  });

  test("does not elsewhere, each said why", async () => {
    const cases: [Partial<ProbeIo>, RegExp][] = [
      [{ os: "macos" }, /not Linux/],
      [{ env: { STILLFAIL_JOB_CGROUP: "0" } }, /STILLFAIL_JOB_CGROUP=0/],
      [{ env: { STILLFAIL_JOB_MEMORY_LIMIT_BYTES: "0" } }, /LIMIT_BYTES=0/],
      [{ find: async () => null }, /no systemd-run/],
      [{ run: async () => { throw new Error("Failed to connect to user scope bus via local transport"); } }, /no user scope: Failed to connect/],
      // (no memory controller delegated: the scope's memory.max is not there, or not what was asked)
      [{ run: async (_program, args) => `${args.at(-1)}\n` }, /not delegated/],
      [{ run: async (_program, args) => `${args.at(-1)}\nmax\n` }, /not delegated \(memory.max max\)/],
    ];
    for (const [over, why] of cases) {
      const said = await probeFence(io(over));
      assert.equal(said.fence, null);
      assert.match(said.why, why);
      assert.equal(said.alone, "");
    }
  });
});

describe("the station's own oom_score_adj", () => {
  const io = (now: string, allowed: (v: string) => boolean) => {
    const wrote: string[] = [];
    return { wrote, read: async () => now, write: async (v: string) => { if (!allowed(v)) throw new Error("EACCES"); wrote.push(v); } };
  };

  test("lowered to 0 where it may, else to its manager's floor, else left", async () => {
    assert.equal(await lowerOomScore(io("200\n", () => true)), 0);
    const user = io("200\n", (v) => Number(v) >= 100);
    assert.equal(await lowerOomScore(user), 100);
    assert.deepEqual(user.wrote, ["100"]);
    assert.equal(await lowerOomScore(io("200", () => false)), 200);
    assert.equal(await lowerOomScore(io("50", (v) => Number(v) >= 20)), 50, "never raised");
  });

  test("left where it is at 0 or below, and when unreadable", async () => {
    const zero = io("0", () => true);
    assert.equal(await lowerOomScore(zero), 0);
    assert.equal(await lowerOomScore(io("-500", () => true)), -500);
    assert.deepEqual(zero.wrote, []);
    assert.equal(await lowerOomScore({ read: async () => { throw new Error("ENOENT"); }, write: async () => {} }), null);
  });
});

describe("the leader's shell", { skip: WINDOWS ? "a POSIX shell's" : false }, () => {
  test("is the job's shell with the fence's words after it", () => {
    const [sh, args] = fencedShell(jobShell("make", "/e", "/l"), fenceOf("/sr"), "/e.scope");
    assert.equal(sh, "/bin/sh");
    assert.deepEqual(args, ["-c", FENCE, "stillfail-job", "make", "/e", "/l", `exec >>"$3" 2>&1; ${WRAPPER}`, "/e.scope", killedNote(fenceOf("/sr").limits), "/sr", "--user", "--scope", "--"]);
    assert.throws(() => fencedShell(["/bin/sh", ["-c", "x"]], fenceOf("/sr"), "/m"));
  });

  for (const ok of [true, false]) {
    test(`runs the job once with its exit code and log, ${ok ? "in the scope" : "here when the scope could not be made"}`, async () => {
      const dir = scratch();
      const exit = join(dir, "exit");
      const log = join(dir, "log");
      const marker = join(dir, "exit.scope");
      const runs = join(dir, "runs");
      const shell = fencedShell(jobShell(`echo ran >>'${runs}'; echo "said 'it'"; exit 7`, exit, log), fenceOf(standIn(dir, ok)), marker);
      const { code } = await runGrouped(shell, dir);
      assert.equal(code, 7);
      assert.equal(readFileSync(runs, "utf8"), "ran\n", "once");
      assert.equal(readFileSync(exit, "utf8"), "7");
      assert.equal(readFileSync(log, "utf8"), "said 'it'\n");
      assert.ok(!existsSync(marker), "its marker taken away");
      assert.equal(existsSync(join(dir, "scoped")), ok, "systemd-run asked");
    });
  }

  test("a job the scope ran and that failed before its exit file is not run again", async () => {
    const dir = scratch();
    const runs = join(dir, "runs");
    // (killed before the wrapper writes its exit file, as the scope's OOM kill would)
    const shell = fencedShell(jobShell(`echo ran >>'${runs}'; kill -9 $PPID`, join(dir, "exit"), join(dir, "log")), fenceOf(standIn(dir, true)), join(dir, "m"));
    const { code } = await runGrouped(shell, dir);
    assert.equal(code, 137);
    assert.equal(readFileSync(runs, "utf8"), "ran\n");
    assert.equal(readFileSync(join(dir, "exit"), "utf8"), "137", "its exit file written for it, whole");
    assert.ok(!existsSync(join(dir, "exit.tmp")));
    assert.equal(readFileSync(join(dir, "log"), "utf8"), `${killedNote(fenceOf("x").limits)}\n`, "its log says why");
    assert.match(killedNote(fenceOf("x").limits), /memory ceiling of 1024 MiB$/);
    assert.equal(readFileSync(join(dir, "scoped"), "utf8"), "scoped\n");
  });
});

describe("the leader's shell in the slice", { skip: WINDOWS ? "a POSIX shell's" : false }, () => {
  test("a job killed there is told of both ceilings, its exit file written whole", async () => {
    const dir = scratch();
    const fence = fenceOf(standIn(dir, true), 3 * GiB);
    const shell = fencedShell(jobShell("kill -9 $PPID", join(dir, "exit"), join(dir, "log")), fence, join(dir, "m"));
    assert.ok(shell[1].includes(`--slice=${JOBS_SLICE}`));
    const { code } = await runGrouped(shell, dir);
    assert.equal(code, 137);
    assert.equal(readFileSync(join(dir, "exit"), "utf8"), "137");
    assert.equal(readFileSync(join(dir, "log"), "utf8"), `${killedNote(fence.limits, 3 * GiB)}\n`);
    assert.match(readFileSync(join(dir, "log"), "utf8"), /all jobs' together of 3072 MiB/);
  });
});

describe("the leader's shell, a job's own 137", { skip: WINDOWS ? "a POSIX shell's" : false }, () => {
  test("is the job's to say: no word of a memory ceiling", async () => {
    const dir = scratch();
    const shell = fencedShell(jobShell("echo mine; exit 137", join(dir, "exit"), join(dir, "log")), fenceOf(standIn(dir, true)), join(dir, "m"));
    const { code } = await runGrouped(shell, dir);
    assert.equal(code, 137);
    assert.equal(readFileSync(join(dir, "exit"), "utf8"), "137");
    assert.equal(readFileSync(join(dir, "log"), "utf8"), "mine\n");
  });
});

describe("fenced jobs", { skip: WINDOWS ? "a POSIX shell's" : false }, () => {
  function rig(ok: boolean) {
    const dir = scratch();
    const store = Store.open(":memory:");
    stores.push(store);
    const jobs = new Jobs({ store, data: dir, notify: () => {}, link: () => null, fence: async () => fenceOf(standIn(dir, ok)) });
    all.push(jobs);
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true });
    return { dir, store, jobs, work };
  }
  /// What a real process does has no event here: looked at every 5 ms, failed after 10 s.
  const until = async (check: () => boolean) => {
    const by = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > by) throw new Error("not within 10 s");
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  for (const ok of [true, false]) {
    test(`keep their group: what they start is the leader's, stopped whole (${ok ? "scoped" : "fallen back"})`, async () => {
      const r = rig(ok);
      const pids = join(r.dir, "pids");
      const job = await r.jobs.start("s1", "long", `sleep 300 & echo "$! $(ps -o pgid= -p $!)" >'${pids}'; wait`, r.work, null, false);
      await until(() => existsSync(pids) && readFileSync(pids, "utf8").endsWith("\n"));
      const pgid = r.store.getJob(job.id)!.pgid!;
      const [sleeper, group] = readFileSync(pids, "utf8").trim().split(/\s+/).map(Number);
      assert.equal(group, pgid, "the sleeper is in the leader's group");
      assert.ok(groupAlive(pgid));
      await r.jobs.stop(job.id);
      assert.equal(existsSync(join(r.dir, "scoped")), ok, "systemd-run asked");
      assert.ok(!groupAlive(pgid), "stopped whole");
      assert.throws(() => process.kill(sleeper!, 0));
    });
  }

  test("a job the scope killed while no station ran is told as ended, not run again", async () => {
    const before = rig(true);
    const fifo = join(before.dir, "go");
    execFileSync("mkfifo", [fifo]);
    // (its shell killed as the scope's OOM kill would, once let go)
    const job = await before.jobs.start("s1", "hog", `cat '${fifo}' >/dev/null; kill -9 $PPID`, before.work, null, false);
    await before.jobs.shutdown();
    const pgid = before.store.getJob(job.id)!.pgid!;
    await writeFile(fifo, "go");
    await until(() => existsSync(before.jobs.exitFile(job.id)) && !groupAlive(pgid));
    assert.equal(before.store.getJob(job.id)!.state, "running", "still running on record");
    const after = new Jobs({ store: before.store, data: before.dir, notify: () => {}, link: () => null, fence: async () => fenceOf(standIn(before.dir, true)) });
    all.push(after);
    await after.relaunch();
    await until(() => before.store.getJob(job.id)!.state === "exited");
    const ended = before.store.getJob(job.id)!;
    assert.deepEqual([ended.exitCode, ended.restarts], [137, 0]);
    assert.ok(readFileSync(job.log, "utf8").includes("memory ceiling"));
  });

  test("a job that ends has its exit code taken in", async () => {
    const r = rig(true);
    const job = await r.jobs.start("s1", "short", "exit 3", r.work, null, false);
    await until(() => r.store.getJob(job.id)!.state !== "running");
    assert.equal(r.store.getJob(job.id)!.exitCode, 3);
  });
});
