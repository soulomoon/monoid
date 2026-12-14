// A job's memory fenced by the kernel (Linux, cgroup v2): each job runs in a transient systemd scope of the station's
// user manager with a hard memory ceiling (MemoryMax), throttled before it (MemoryHigh, only where the machine has
// swap enough), and killed whole when it goes over (OOMPolicy=kill: memory.oom.group). Without swap, MemoryHigh holds a job
// that reaches it in the kernel's reclaim (D state, `mem_cgroup_handle_over_high`) for good instead of letting it reach
// the ceiling and be killed: its anonymous memory has nowhere to go. The memory watch (jobs/memory.ts) looks every few seconds and asks agents to
// act; a job that takes all the machine's memory in less time than that is stopped by the kernel at its ceiling instead
// of the machine's OOM killer picking among everything (the station too).
//
// How a job is started stays as it was: its shell (`WRAPPER`) is the leader of a process group of its own (pgid = its
// pid), followed, stopped and taken up after a restart by that pgid. The leader here is a small shell (FENCE) that
// raises its own oom_score_adj to OOM_FIRST, then runs `systemd-run --user --scope … -- <the job's shell>`: systemd-run
// moves itself into the new scope and execs, so the job's processes keep the leader's session and group (a scope only
// changes their cgroup) and the leader passes their exit code on. Where systemd-run could not make the scope (the user
// manager went away after the probe, its bus is not there), the command never ran (no marker), and the leader runs the
// job's shell as before, unfenced: a job is never refused for this.
//
// Whether a station fences at all is probed once (`jobFence`): Linux, `systemd-run` on PATH, and a probe scope whose own
// cgroup reads back the asked memory.max (the user manager is there and has the memory controller delegated). Anything
// else (a container, no user manager, macOS) runs jobs as before. systemd-run may expand `$NAME` and `${NAME}` in a
// scope's command line (a scope's default from systemd 258), which would change the leader's script, the job's and its
// command: each probe goes with `--expand-environment=no` and, where systemd-run refuses it (before 254), without it,
// and is taken only where its shell said PROBE_WORD back as given; jobs then go as the probe went.
// `STILLFAIL_JOB_CGROUP=0` turns it off; `STILLFAIL_JOB_MEMORY_LIMIT_BYTES` sets the ceiling (0 turns it off).
//
// A job's own ceiling does not hold two jobs together: each may take nearly all the machine leaves. So every job's
// scope is put in one slice of the user manager (JOBS_SLICE), whose own MemoryMax (`jobsLimit`) is all the jobs'
// ceiling together: the kernel kills in that slice once its scopes hold that much between them, one scope whole (the
// scope's OOMPolicy=kill), and the others run on. The slice's ceiling is a runtime property of the user manager
// (`systemctl --user set-property --runtime`: a drop-in under $XDG_RUNTIME_DIR, kept while the slice comes and goes,
// gone with the machine's restart), set again at each probe. Where it cannot be set, or a probe scope in the slice does
// not read it back from its parent, jobs keep their own scopes as before, outside the slice.
// `STILLFAIL_JOBS_MEMORY_LIMIT_BYTES` sets it (0: no slice). The slice has no MemoryHigh at all.
//
// The station itself: `protectSelfOomScore` lowers Node's oom_score_adj at start as far as it may (an unprivileged
// process may lower it to the floor its manager set: a systemd user manager's is 100), so the station is never as
// likely to be taken by the OOM killer as what its agents run (OOM_FIRST).
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { log } from "../ops/log.ts";
import { PROBE_WORD } from "./agent-scope.ts";
import { platform } from "../platform/index.ts";

const GiB = 1024 ** 3;

/// The oom_score_adj a job's processes start with (jobs/memory.ts OOM_FIRST; that module is not imported here: it
/// imports jobs.ts).
export const JOB_OOM_SCORE = 500;

/// How long the probe scope may take before the station runs jobs unfenced.
export const PROBE_MS = 5000;

/// What the limits are aligned down to: the kernel keeps memory.max and memory.high in whole pages (4, 16 or 64 KiB) and
/// rounds what it is given down to one.
export const LIMIT_ALIGN = 64 * 1024;

const aligned = (bytes: number): number => bytes - (bytes % LIMIT_ALIGN);

/// `high`: null where it is not set (not swap enough to hold what is between it and `max`).
export type MemoryLimits = { max: number; high: number | null };

/// The slice of the station's user manager every fenced job's scope is in.
export const JOBS_SLICE = "stillfail-jobs.slice";

/// What a machine of `total` bytes leaves its jobs: all but max(4 GiB, a quarter of it), 1 GiB at least, in whole
/// LIMIT_ALIGN.
const machineLeaves = (total: number): number => aligned(Math.max(GiB, Math.floor(total - Math.max(4 * GiB, Math.floor(total / 4)))));

/// A whole number of bytes an environment variable says; null when it says none.
function askedBytes(value: string | undefined): number | null {
  const asked = value?.trim();
  return asked !== undefined && asked !== "" && /^\d+$/.test(asked) && Number.isSafeInteger(Number(asked)) ? Number(asked) : null;
}

/// All the jobs' memory ceiling together (the slice's MemoryMax): what the machine leaves its jobs, and never under one
/// job's own ceiling `jobMax` (one set over it by STILLFAIL_JOB_MEMORY_LIMIT_BYTES is kept); `STILLFAIL_JOBS_MEMORY_LIMIT_BYTES`
/// (a whole number of bytes, taken as it is) in place of it; 0: none (null), each job with its own ceiling alone.
export function jobsLimit(total: number, env: NodeJS.ProcessEnv, jobMax: number): number | null {
  const asked = askedBytes(env.STILLFAIL_JOBS_MEMORY_LIMIT_BYTES);
  if (asked !== null) return asked === 0 ? null : asked;
  return Math.max(machineLeaves(total), jobMax);
}

/// A job's memory ceiling on a machine of `total` bytes: what leaves the machine max(4 GiB, a quarter of it), 1 GiB at
/// least, in whole LIMIT_ALIGN; `STILLFAIL_JOB_MEMORY_LIMIT_BYTES` (a whole number of bytes, taken as it is) in place of
/// it; 0: none (null). Throttled from 85% of it only where `swapBytes` holds the rest: anonymous memory has nowhere
/// else to go, and a job held at MemoryHigh with no room left stays in the kernel's reclaim for good.
export function memoryLimits(total: number, env: NodeJS.ProcessEnv, swapBytes: number): MemoryLimits | null {
  const max = askedBytes(env.STILLFAIL_JOB_MEMORY_LIMIT_BYTES) ?? machineLeaves(total);
  if (max === 0) return null;
  const high = aligned(Math.floor((max * 85) / 100));
  return { max, high: high > 0 && swapBytes >= max - high ? high : null };
}

/// How a job is fenced: systemd-run and its arguments up to and including `--`, the job's shell after them. `total`:
/// all the jobs' ceiling together, their scopes in JOBS_SLICE; null: each scope by itself.
export type Fence = { argv: string[]; limits: MemoryLimits; total: number | null };

/// The scope's arguments for `limits`, in JOBS_SLICE where `sliced`; `keepWords`: with `--expand-environment=no`.
export function scopeArgv(systemdRun: string, limits: MemoryLimits, sliced = false, keepWords = false): string[] {
  return [
    systemdRun, "--user", "--scope", "--quiet", "--collect", ...(sliced ? [`--slice=${JOBS_SLICE}`] : []),
    "-p", `MemoryMax=${limits.max}`, ...(limits.high !== null ? ["-p", `MemoryHigh=${limits.high}`] : []), "-p", "OOMPolicy=kill",
    ...(keepWords ? ["--expand-environment=no"] : []), "--",
  ];
}

/// The leader's script. Its words: $0..$3 the job shell's own ($0 its name, $1 the command, $2 the exit file, $3 the
/// log), $4 the job shell's script, $5 the marker the scope writes once it runs, $6 what the log is told when the scope
/// was killed (SIGKILL: its OOM kill takes the whole scope, the job's shell too, so nothing else says it), then the
/// fence's argv. The scope's first shell writes the marker and execs the job's shell: no marker after systemd-run means
/// it never ran there, and runs here instead. Where the job's shell ended without writing its exit file (the scope
/// killed), this one writes it as the shell would (moved into place whole), so a station that took the job up after a
/// restart reads how it ended rather than starting it again. (A stop or the machine's restart ends this shell too: it
/// writes nothing then, and a job gone without a word still runs again.)
export const FENCE = [
  `{ echo ${JOB_OOM_SCORE} >/proc/self/oom_score_adj; } 2>/dev/null`,
  `n=$0 c=$1 e=$2 l=$3 i=$4 m=$5 k=$6`,
  `shift 6`,
  `"$@" /bin/sh -c ': >"$0" && exec "$@"' "$m" /bin/sh -c "$i" "$n" "$c" "$e" "$l"`,
  `code=$?`,
  `if [ -e "$m" ]; then rm -f "$m"; if [ ! -e "$e" ]; then if [ "$code" = 137 ]; then printf '%s\\n' "$k" >>"$l"; fi; printf '%s' "$code" >"$e.tmp" && mv -f "$e.tmp" "$e"; fi; exit "$code"; fi`,
  `exec /bin/sh -c "$i" "$n" "$c" "$e" "$l"`,
].join("\n");

/// What a job's log is told when its scope was killed: at its own ceiling, or (`total`) at all the jobs' together.
export const killedNote = (limits: MemoryLimits, total: number | null = null): string =>
  `[still.fail] killed (SIGKILL), most likely by the kernel at this job's memory ceiling of ${Math.round(limits.max / 1024 ** 2)} MiB`
  + (total !== null ? ` or at all jobs' together of ${Math.round(total / 1024 ** 2)} MiB` : "");

/// The job's shell (`[sh, ["-c", script, name, command, exit, log]]`) under `fence`, its marker at `marker`.
export function fencedShell(shell: [string, string[]], fence: Fence, marker: string): [string, string[]] {
  const [sh, args] = shell;
  if (args[0] !== "-c" || args.length !== 6) throw new Error("a job's shell is -c <script> <name> <command> <exit> <log>");
  const [, script, name, command, exit, logFile] = args as [string, string, string, string, string, string];
  return [sh, ["-c", FENCE, name, command, exit, logFile, script, marker, killedNote(fence.limits, fence.total), ...fence.argv]];
}

/// What the probe asks: its $1 as it came (PROBE_WORD), then the probe scope's own cgroup's memory.max.
export const PROBE_SCRIPT = `printf '%s\\n' "$1"; cat "/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)/memory.max"`;

/// What the probe in the slice asks: its $1 as it came, the probe scope's own memory.max, then that of the cgroup it is
/// in (the slice's).
export const SLICE_PROBE_SCRIPT = `printf '%s\\n' "$1"; d="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)"; cat "$d/memory.max" "\${d%/*}/memory.max"`;

/// The slice's property: all the jobs' ceiling together.
export const sliceArgs = (total: number): string[] => ["--user", "set-property", "--runtime", JOBS_SLICE, `MemoryMax=${total}`];

/// Whether a memory.max the kernel said is `asked` as it keeps it (rounded down to its page).
function kept(said: string | undefined, asked: number): boolean {
  const got = said !== undefined && /^\d+$/.test(said) ? Number(said) : NaN;
  return got > 0 && got <= asked && asked - got < LIMIT_ALIGN;
}

/// A probe scope's script run with `--expand-environment=no`, else (a systemd-run before 254 refuses it) without; the
/// argv it went with and what it said after its word; a string: why not, where its word did not come back as given
/// (systemd-run expanding the scope's words). Rejects where neither ran.
async function probeScope(io: ProbeIo, systemdRun: string, limits: MemoryLimits, sliced: boolean, script: string): Promise<{ argv: string[]; said: string } | string> {
  const probeIn = (argv: string[]) => io.run(argv[0]!, [...argv.slice(1), "/bin/sh", "-c", script, "_", PROBE_WORD]);
  let argv = scopeArgv(systemdRun, limits, sliced, true);
  let said: string;
  try {
    said = await probeIn(argv);
  } catch {
    argv = scopeArgv(systemdRun, limits, sliced, false);
    said = await probeIn(argv);
  }
  const end = said.indexOf("\n");
  const word = end < 0 ? said : said.slice(0, end);
  if (word !== PROBE_WORD) return `systemd-run changed the scope's words: ${PROBE_WORD} came as ${JSON.stringify(word.slice(0, 60))}`;
  return { argv, said: end < 0 ? "" : said.slice(end + 1) };
}

export type ProbeIo = {
  os: string;
  env: NodeJS.ProcessEnv;
  total: () => number;
  /// The machine's swap (SwapTotal); 0 where it cannot be read.
  swapBytes: () => Promise<number>;
  find: (name: string) => Promise<string | null>;
  /// Runs a command, its stdout; rejects when it fails or takes over PROBE_MS.
  run: (program: string, args: string[]) => Promise<string>;
};

/// The fence with all the jobs under one ceiling: the slice's MemoryMax set, and read back by a probe scope in it
/// beside its own. A string: why not (the jobs keep their own scopes alone).
async function probeSliced(io: ProbeIo, systemdRun: string, limits: MemoryLimits): Promise<Fence | string> {
  const total = jobsLimit(io.total(), io.env, limits.max);
  if (total === null) return "STILLFAIL_JOBS_MEMORY_LIMIT_BYTES=0";
  const systemctl = await io.find("systemctl");
  if (systemctl === null) return "no systemctl";
  let probe: Awaited<ReturnType<typeof probeScope>>;
  try {
    await io.run(systemctl, sliceArgs(total));
    probe = await probeScope(io, systemdRun, limits, true, SLICE_PROBE_SCRIPT);
  } catch (error) {
    return ((error as Error).message.split("\n")[0] ?? "").slice(0, 200);
  }
  if (typeof probe === "string") return probe;
  const { argv, said } = probe;
  const [own, parent] = said.trim().split(/\s+/);
  if (!kept(own, limits.max) || !kept(parent, total)) return `the slice's memory.max not as set (${said.trim().replace(/\s+/g, " ").slice(0, 80) || "missing"})`;
  return { argv, limits, total };
}

/// Whether jobs are fenced here, and how; null with why not. `alone`: why the fenced jobs are not under one ceiling
/// together ("" when they are, or when they are not fenced at all). The slice is tried first: where it holds, its probe
/// scope has said all the other would.
export async function probeFence(io: ProbeIo): Promise<{ fence: Fence | null; why: string; alone: string }> {
  if (io.os !== "linux") return { fence: null, why: "not Linux", alone: "" };
  if (io.env.STILLFAIL_JOB_CGROUP === "0") return { fence: null, why: "STILLFAIL_JOB_CGROUP=0", alone: "" };
  const limits = memoryLimits(io.total(), io.env, await io.swapBytes());
  if (limits === null) return { fence: null, why: "STILLFAIL_JOB_MEMORY_LIMIT_BYTES=0", alone: "" };
  const systemdRun = await io.find("systemd-run");
  if (systemdRun === null) return { fence: null, why: "no systemd-run", alone: "" };
  const sliced = await probeSliced(io, systemdRun, limits);
  if (typeof sliced !== "string") return { fence: sliced, why: "", alone: "" };
  let probe: Awaited<ReturnType<typeof probeScope>>;
  try {
    probe = await probeScope(io, systemdRun, limits, false, PROBE_SCRIPT);
  } catch (error) {
    return { fence: null, why: `no user scope: ${((error as Error).message.split("\n")[0] ?? "").slice(0, 200)}`, alone: "" };
  }
  if (typeof probe === "string") return { fence: null, why: probe, alone: "" };
  const { argv, said } = probe;
  if (!kept(said.trim(), limits.max)) {
    return { fence: null, why: `memory controller not delegated (memory.max ${said.trim().slice(0, 40) || "missing"})`, alone: "" };
  }
  return { fence: { argv, limits, total: null }, why: "", alone: sliced };
}

const liveIo = (): ProbeIo => ({
  os: platform.os,
  env: process.env,
  total: totalmem,
  swapBytes: () => readFile("/proc/meminfo", "utf8").then((info) => Number(/^SwapTotal:\s+(\d+)\s+kB/m.exec(info)?.[1] ?? 0) * 1024, () => 0),
  find: async (name) => (await platform.findCommandSoon(name, process.env))?.onPath ?? null,
  run: (program, args) => new Promise((resolve, reject) => {
    execFile(program, args, { timeout: PROBE_MS, encoding: "utf8", env: process.env }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  }),
});

let probed: Promise<Fence | null> | null = null;

/// This station's fence for its jobs, probed once (the first job waits for it, ~50 ms); null: jobs run unfenced.
export function jobFence(): Promise<Fence | null> {
  if (probed !== null) return probed;
  probed = probeFence(liveIo()).then(
    ({ fence, why, alone }) => {
      if (fence !== null) log.info("jobs", "jobs fenced in cgroup scopes", { memoryMax: fence.limits.max, memoryHigh: fence.limits.high, allJobsMax: fence.total, ...(alone !== "" ? { notUnderOne: alone } : {}) });
      else if (platform.os === "linux") log.info("jobs", "jobs not fenced in cgroup scopes", { why });
      return fence;
    },
    () => null,
  );
  return probed;
}

export type OomIo = { read: () => Promise<string>; write: (value: string) => Promise<void> };

/// Lowers the process's oom_score_adj from above 0 to 0, else to `floors` in turn (an unprivileged process may lower it
/// only to the floor its manager set); none taken quietly. What it is after.
export async function lowerOomScore(io: OomIo, floors: readonly number[] = [0, 100]): Promise<number | null> {
  const said = (await io.read().catch(() => "")).trim();
  const now = said === "" ? NaN : Number(said);
  if (!Number.isInteger(now)) return null;
  if (now <= 0) return now;
  for (const to of floors) {
    if (to >= now) continue;
    try {
      await io.write(String(to));
      return to;
    } catch {}
  }
  return now;
}

/// The station's own oom_score_adj lowered as far as it may (Linux; nothing elsewhere).
export async function protectSelfOomScore(): Promise<void> {
  if (platform.os !== "linux") return;
  const file = "/proc/self/oom_score_adj";
  const was = (await readFile(file, "utf8").catch(() => "")).trim();
  const now = await lowerOomScore({ read: async () => was, write: (v) => writeFile(file, v) });
  if (now !== null && String(now) !== was) log.info("station", "the station's oom_score_adj lowered", { from: Number(was), to: now });
}
