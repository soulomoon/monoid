// The station's watch over the memory of what its agents run: their jobs and other
// stations' tasks here, and the commands the agents' runtimes run themselves (a test an agent starts in its own shell).
// Nothing is stopped for using much: its agent is told. Only when the system says it is about to run out of memory
// (critical) is the largest of them stopped, one at a time, its agent told why: the machine is kept up.
//
// - A unit is what is stopped together: a job's process group (and what its members started), or one command a
//   runtime started (a child of the runtime's process, and all under it). The runtimes themselves, the runners and the
//   station are never units.
// - A unit over LIMIT (an eighth of the machine's memory, 2 GiB at least): its agent told, again each time it doubles.
// - The memory under pressure (high): the agents of the largest few told, once each while it lasts. (The queue,
//   jobs/admit.ts, starts no task meanwhile.)
// - Critical: the largest unit stopped (SIGTERM, SIGKILL after STOP_GRACE_MS); another only SETTLE_MS later, if it is
//   still critical. An orphaned command goes first.
// - An orphaned command: what a runtime's command started that outlived it (its shell gone, it was left to the system),
//   still its session's (either remembered from an earlier look, or discovered by a working directory inside the
//   station's session/remote roots when it detached before the first poll or survived a station restart). Nothing waits
//   on it: under pressure the largest over TOLD_MIN is stopped, one a look, its agent told.
// - The agents' own commands queue as other stations' tasks do (jobs/admit.ts): under pressure only the earliest big
//   command (over PAUSED_MIN) of the runtimes runs on, the others paused (SIGSTOP), their agents told; once the pressure
//   is gone they go on (SIGCONT), the earliest first, one a look. What is paused is written down (`savePaused`) so a
//   station that ends or restarts meanwhile lets them go on (close, `resumeSaved`).
//
// Looked at once on start, then every WATCH_MS, every PRESSED_MS under pressure, when the memory is read exactly
// (macOS: the processes' footprint, which counts what is compressed or swapped out, where resident memory does not).
//
// What the kernel kills for memory itself (Linux's OOM killer, which can come before this watch sees any pressure: a
// hypervisor out of memory for the guest, a cgroup's limit) is heard as the kernel logs it (/dev/kmsg, `kernelKills`):
// the process is gone by then, so its agent is found in the last look's units (`#seen`) and told what was killed.
// So that the kernel takes what the agents run before the station itself (Node is the biggest single process of the
// service, every process of which has the service's oom_score_adj), each look raises its units' processes to
// OOM_FIRST (`killFirst`); the runtimes and the station keep theirs.
import { execFile, spawn } from "node:child_process";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Clock } from "effect";
import { runnerId } from "../agents/process.ts";
import { liveRunners, type RunnerInfo } from "../agents/runner.ts";
import { RUNTIME_KINDS } from "../agents/runtime.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { type ProcessInfo, platform, treeOf } from "../platform/index.ts";
import { runnerBinarySoon } from "../platform/processes.ts";
import type { Store } from "../store/store.ts";
import type { DirectorySession } from "../store/session-directory.ts";
import type { ProcessJob } from "../store/process-jobs.ts";
import type { Pressure } from "./admit.ts";
import { type Jobs, named } from "./jobs.ts";

export const WATCH_MS = 10_000;
/// Under pressure, a look every PRESSED_MS: a swapless machine goes from high to stalled in seconds.
export const PRESSED_MS = 2000;
/// What is paused goes on only after this many looks in a row without pressure: one look's ease (a paused command no
/// longer allocating, the kernel's averages falling) is not memory to spare.
export const EASED_LOOKS = 2;
export const SETTLE_MS = 15_000;
export const STOP_GRACE_MS = 5000;
/// What is told under pressure and stopped when critical is at least this big: a small one would not help.
export const TOLD_MIN = 512 * 1024 ** 2;
/// How many agents are told when the memory comes under pressure.
export const TOLD_PRESSED = 3;
/// A runtime's command waits paused under pressure only from this big: a build, a proof, a test suite, never the small
/// servers a runtime keeps (an MCP server, its browser), which it would hang on.
export const PAUSED_MIN = 2 * 1024 ** 3;
/// The oom_score_adj (Linux: -1000..1000, higher killed first) of what the agents run, over the station's own.
export const OOM_FIRST = 500;
/// Maximum unclaimed high-memory processes whose cwds are inspected per look for detached session/remote orphans.
export const DETACHED_SCAN_MAX = 64;

/// A unit's agent told when it is over this: an eighth of the machine's memory, 2 GiB at least.
export const limitOf = (totalBytes: number): number => Math.max(2 * 1024 ** 3, Math.floor(totalBytes / 8));

export type Unit = {
  /// The same unit from one look to the next: its job, or the command's pid.
  key: string;
  /// Whose (a session key); null when not known (a command of a runtime shared by sessions, in no session's directory).
  session: string | null;
  /// Its job, when it is one.
  job: string | null;
  /// How its agent is told of it.
  label: string;
  pids: number[];
  bytes: number;
  /// A runtime's command that outlived its shell: nothing waits on it.
  orphan?: boolean;
};

/// A process of a runtime's command as last seen: whose, and its name (a pid taken again by another program is not it).
export type Remembered = { session: string | null; command: string; label: string };

export type WatchedJob = { id: string; session: string; pgid: number; label: string };
export type WatchedAgent = { pid: number; runner?: number; session: string | null };

/// Linux cgroup v2 memory accounting for the station's own cgroup: anonymous bytes and member PIDs; and, where the
/// agents' processes start in cgroup scopes of their own (agent-scope.ts), their slice's memory.current.
export type CgroupMemory = { anonBytes: number; pids: ReadonlySet<number>; agentsBytes?: number };

/// The agents' slice's memory.current beside a station's cgroup `rel` (in its user manager), where there is one.
export function agentsSliceOf(rel: string): string | null {
  const manager = /^(.*\/user@\d+\.service)(?:\/|$)/.exec(rel)?.[1];
  return manager === undefined ? null : `/sys/fs/cgroup${manager}/stillfail.slice/stillfail-agents.slice/memory.current`;
}

function normalizeRoot(root: string): string | null {
  const trimmed = root.replace(/[\\/]+$/, "");
  return trimmed === "" ? null : trimmed;
}

function withinRoot(dir: string, normalizedRoot: string): boolean {
  return dir === normalizedRoot || dir.startsWith(`${normalizedRoot}/`) || dir.startsWith(`${normalizedRoot}\\`);
}

/// The unified cgroup v2 path from `/proc/self/cgroup` (`0::<path>`); null for the root cgroup, cgroup v1, or bad paths.
export function cgroupV2Path(procCgroup: string): string | null {
  for (const line of procCgroup.split("\n")) {
    if (!line.startsWith("0::")) continue;
    const rel = line.slice(3).trim();
    if (rel === "" || rel === "/" || !rel.startsWith("/") || rel.split("/").includes("..")) return null;
    return rel;
  }
  return null;
}

/// Parses `anon <bytes>` from Linux cgroup v2 `memory.stat`; null if missing.
export function parseCgroupAnon(memoryStat: string): number | null {
  for (const line of memoryStat.split("\n")) {
    const m = /^anon\s+(\d+)\s*$/.exec(line);
    if (m) {
      const n = Number(m[1]);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
  }
  return null;
}

/// Parses PIDs from Linux cgroup v2 `cgroup.procs`.
export function parseCgroupPids(cgroupProcs: string): Set<number> {
  const pids = new Set<number>();
  for (const line of cgroupProcs.split("\n")) {
    const n = Number(line.trim());
    if (Number.isInteger(n) && n > 0) pids.add(n);
  }
  return pids;
}

/// Reads the station's Linux cgroup v2 anonymous memory and member PIDs; null off Linux, on root cgroup, or on error.
export async function readSelfCgroupMemory(): Promise<CgroupMemory | null> {
  const rel = await readFile("/proc/self/cgroup", "utf8").then(cgroupV2Path, () => null);
  if (rel === null) return null;
  const base = `/sys/fs/cgroup${rel}`;
  const agents = agentsSliceOf(rel);
  const [statText, procsText, agentsText] = await Promise.all([
    readFile(`${base}/memory.stat`, "utf8").catch(() => null),
    readFile(`${base}/cgroup.procs`, "utf8").catch(() => null),
    agents === null ? null : readFile(agents, "utf8").catch(() => null),
  ]);
  if (statText === null) return null;
  const anonBytes = parseCgroupAnon(statText);
  if (anonBytes === null) return null;
  const agentsBytes = agentsText === null ? NaN : Number(agentsText.trim());
  return { anonBytes, pids: procsText === null ? new Set() : parseCgroupPids(procsText), ...(Number.isSafeInteger(agentsBytes) ? { agentsBytes } : {}) };
}

/// Unclaimed, non-station, non-agent process subtrees over `minBytes` whose working directories should be inspected for
/// detached session/remote orphans (processes that escaped before the first poll or survived a station restart).
export function detachedOrphanCandidates(
  table: readonly ProcessInfo[],
  agents: readonly WatchedAgent[],
  self: number,
  claimed: ReadonlySet<number>,
  skip?: ReadonlyMap<number, string>,
  minBytes = TOLD_MIN,
  maxCandidates = DETACHED_SCAN_MAX,
): { candidates: number[]; protectedPids: Set<number> } {
  const { byPid, children } = treeOf(table);
  const protectedPids = new Set<number>(claimed);
  protectedPids.add(1);
  const protectAncestors = (start: number) => {
    let cur: number | undefined = start;
    while (cur !== undefined && cur > 0 && !protectedPids.has(cur)) {
      protectedPids.add(cur);
      const next: number | undefined = byPid.get(cur)?.ppid;
      cur = next !== undefined && next !== cur ? next : undefined;
    }
  };
  protectAncestors(self);
  for (const a of agents) {
    protectAncestors(a.pid);
    if (a.runner !== undefined) protectAncestors(a.runner);
  }
  // Protect internal station children (readers, serve, builders, git, kmsg) without crossing into runners/agents/jobs.
  for (const queue = [...(children.get(self) ?? [])]; queue.length > 0; ) {
    const pid = queue.pop()!;
    if (protectedPids.has(pid) || !byPid.has(pid)) continue;
    protectedPids.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }

  const memo = new Map<number, number>();
  const visiting = new Set<number>();
  const subtreeBytes = (pid: number): number => {
    const hit = memo.get(pid);
    if (hit !== undefined) return hit;
    if (visiting.has(pid)) return 0;
    const proc = byPid.get(pid);
    if (proc === undefined) return 0;
    visiting.add(pid);
    let total = proc.bytes;
    for (const child of children.get(pid) ?? []) {
      if (!protectedPids.has(child)) total += subtreeBytes(child);
    }
    visiting.delete(pid);
    memo.set(pid, total);
    return total;
  };

  const scored: { pid: number; bytes: number }[] = [];
  for (const proc of table) {
    if (protectedPids.has(proc.pid)) continue;
    if (skip?.get(proc.pid) === proc.command) continue;
    const bytes = subtreeBytes(proc.pid);
    if (bytes >= minBytes) scored.push({ pid: proc.pid, bytes });
  }
  scored.sort((a, b) => b.bytes - a.bytes || a.pid - b.pid);
  return { candidates: scored.slice(0, maxCandidates).map((s) => s.pid), protectedPids };
}

/// Promotes topmost unclaimed processes whose working directory lies inside `roots` (station session/remote dirs) into
/// orphan units covering each process's entire unclaimed subtree.
export function detachedOrphanUnits(
  table: readonly ProcessInfo[],
  protectedPids: ReadonlySet<number>,
  cwds: ReadonlyMap<number, string>,
  roots: readonly string[],
  sessionAt: (dir: string) => string | null,
): Unit[] {
  const normalizedRoots = roots.map(normalizeRoot).filter((r): r is string => r !== null);
  if (normalizedRoots.length === 0 || cwds.size === 0) return [];
  const { byPid, children } = treeOf(table);
  const matched = new Set<number>();
  for (const [pid, dir] of cwds) {
    if (protectedPids.has(pid) || !byPid.has(pid)) continue;
    if (normalizedRoots.some((root) => withinRoot(dir, root))) matched.add(pid);
  }
  if (matched.size === 0) return [];

  const hasMatchedAncestor = (pid: number): boolean => {
    const seen = new Set<number>([pid]);
    let cur = byPid.get(pid)?.ppid;
    while (cur !== undefined && cur > 0 && !protectedPids.has(cur) && !seen.has(cur)) {
      if (matched.has(cur)) return true;
      seen.add(cur);
      cur = byPid.get(cur)?.ppid;
    }
    return false;
  };

  const taken = new Set<number>(protectedPids);
  const under = (root: number): number[] => {
    const out: number[] = [];
    for (const queue = [root]; queue.length > 0; ) {
      const pid = queue.pop()!;
      if (taken.has(pid) || !byPid.has(pid)) continue;
      taken.add(pid);
      out.push(pid);
      queue.push(...(children.get(pid) ?? []));
    }
    return out;
  };

  const owners = new Map<string, string | null>();
  const units: Unit[] = [];
  for (const pid of matched) {
    if (hasMatchedAncestor(pid)) continue;
    const pids = under(pid);
    if (pids.length === 0) continue;
    const bytes = pids.reduce((n, id) => n + (byPid.get(id)?.bytes ?? 0), 0);
    const big = pids.reduce((b, id) => ((byPid.get(id)?.bytes ?? 0) > (byPid.get(b)?.bytes ?? 0) ? id : b), pid);
    const program = (byPid.get(big)?.command ?? "").split(/[\\/]/).at(-1) || "a command";
    const dir = cwds.get(pid)!;
    if (!owners.has(dir)) owners.set(dir, sessionAt(dir));
    units.push({
      key: `orphan:${pid}`,
      session: owners.get(dir)!,
      job: null,
      label: `command ${program} (pid ${pid}, left running after its shell ended)`,
      pids,
      bytes,
      orphan: true,
    });
  }
  return units;
}

/// The units of `table`: the jobs' groups first, then the commands each runtime started (children of `agents`' pids).
export function unitsOf(table: readonly ProcessInfo[], jobs: readonly WatchedJob[], agents: readonly WatchedAgent[], self: number,
  remembered: ReadonlyMap<number, Remembered> = new Map()): Unit[] {
  const { byPid, children } = treeOf(table);
  const taken = new Set<number>([self]);
  // What runs the agents is never part of a unit.
  for (const a of agents) taken.add(a.pid);
  const under = (roots: number[]): number[] => {
    const out: number[] = [];
    for (const queue = [...roots]; queue.length > 0; ) {
      const pid = queue.pop()!;
      if (taken.has(pid) || !byPid.has(pid)) continue;
      taken.add(pid);
      out.push(pid);
      queue.push(...(children.get(pid) ?? []));
    }
    return out;
  };
  const sum = (pids: number[]) => pids.reduce((n, pid) => n + (byPid.get(pid)?.bytes ?? 0), 0);
  const units: Unit[] = [];
  for (const j of jobs) {
    const pids = under(table.filter((p) => p.pgid === j.pgid).map((p) => p.pid));
    if (pids.length > 0) units.push({ key: `job:${j.id}`, session: j.session, job: j.id, label: j.label, pids, bytes: sum(pids) });
  }
  for (const a of agents) {
    for (const child of children.get(a.pid) ?? []) {
      const pids = under([child]);
      if (pids.length === 0) continue;
      // Named by its biggest process, the one people would recognize (node, cargo, zig), and the command's pid.
      const big = pids.reduce((b, pid) => ((byPid.get(pid)?.bytes ?? 0) > (byPid.get(b)?.bytes ?? 0) ? pid : b), child);
      const program = (byPid.get(big)?.command ?? "").split(/[\\/]/).at(-1) || "a command";
      units.push({ key: `pid:${child}`, session: a.session, job: null, label: `command ${program} (pid ${child})`, pids, bytes: sum(pids) });
    }
  }
  // What a command left behind: a remembered process no unit took, at the top of what is left of it (its parent not
  // another such), with the name it had.
  const left = (pid: number) => {
    const was = remembered.get(pid);
    const now = byPid.get(pid);
    return was !== undefined && now !== undefined && !taken.has(pid) && was.command === now.command;
  };
  for (const proc of table) {
    if (!left(proc.pid) || left(proc.ppid)) continue;
    const was = remembered.get(proc.pid)!;
    const pids = under([proc.pid]);
    if (pids.length === 0) continue;
    const big = pids.reduce((b, pid) => ((byPid.get(pid)?.bytes ?? 0) > (byPid.get(b)?.bytes ?? 0) ? pid : b), proc.pid);
    const program = (byPid.get(big)?.command ?? proc.command).split(/[\\/]/).at(-1) || "a command";
    units.push({ key: `orphan:${proc.pid}`, session: was.session, job: null, label: `command ${program} (pid ${proc.pid}, left running after its shell ended)`, pids, bytes: sum(pids), orphan: true });
  }
  return units;
}

export type MemoryOptions = {
  clock?: Clock.Clock;
  pressure(): Promise<Pressure | null>;
  table(exact: boolean): Promise<ProcessInfo[] | null>;
  totalBytes(): number;
  /// The working directories of processes, for a command whose session its runtime does not say.
  cwds(pids: number[]): Promise<Map<number, string>>;
  jobs(): WatchedJob[];
  /// The agents' runtimes (their runners' files, read off the station's thread).
  agents(): Promise<WatchedAgent[]>;
  /// The session whose directory `dir` is in.
  sessionAt(dir: string): string | null;
  /// Tells a unit's agent: a job's through the job (another station's task: its notices), a command's its session's.
  tell(unit: Unit, text: string): void;
  stopJob(id: string): Promise<void>;
  signal(pid: number, signal: NodeJS.Signals): void;
  /// Pauses (`stop`) or lets go on a unit's processes at once, where signals cannot (Windows: `runnerPause`), done
  /// when the returned promise settles; one call at a time, in order. Where it is given, stopping a paused unit ends it
  /// as it is (Windows' SIGTERM is TerminateProcess), never letting it go on first. Elsewhere SIGSTOP and SIGCONT.
  pause?(pids: number[], stop: boolean): Promise<void>;
  self: number;
  /// Writes down what is paused (the pids), so another station or this one started again lets them go on.
  savePaused?(pids: number[]): Promise<void>;
  /// Hears each process the kernel kills for memory (`kernelKills`); the returned function stops hearing.
  kills?(heard: (kill: KernelKill) => void): () => void;
  /// The memory free now (bytes), for what an agent is told of a kill.
  freeBytes?(): number;
  /// Makes the kernel kill these processes before the station's own when it runs out of memory (`oomFirst`).
  killFirst?(pids: number[]): void;
  /// Directories owned exclusively by station sessions/tasks (e.g. `<data>/sessions`, `<data>/remote`): unclaimed
  /// high-memory process subtrees whose cwd lies inside one are promoted to orphan units even if detached before a look
  /// or left behind across a station restart.
  orphanRoots?: readonly string[] | (() => Promise<readonly string[]>);
  /// Reads the station's Linux cgroup v2 anonymous memory and member PIDs for unattributed-memory pressure diagnostics.
  cgroup?: () => Promise<CgroupMemory | null>;
  /// Done once before the first look, which waits for it (its failure only logged): letting go what a station before
  /// this one paused (`resumeSaved`) must end before this one pauses and writes down its own.
  beforeFirstLook?: () => Promise<void>;
  /// Called on each look with the effective pressure for the task queue (`"high"` while paused commands remain).
  onPressure?: (pressure: Pressure | null) => void;
};

/// A process the kernel's OOM killer killed: its pid and its name as the kernel gives it (at most 15 characters).
export type KernelKill = { pid: number; name: string };

/// A kill in one record of /dev/kmsg (`<priority>,<sequence>,<microseconds since boot>,<flags>;<text>`), with when it
/// was logged; null for any other record.
export function kmsgKill(record: string): (KernelKill & { usec: number }) | null {
  const m = /^\d+,\d+,(\d+),[^;]*;(?:Memory cgroup out of memory|Out of memory)[^:]*: Killed process (\d+) \((.*?)\)/.exec(record);
  return m ? { usec: Number(m[1]), pid: Number(m[2]), name: m[3]! } : null;
}

const runFile = promisify(execFile);
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

export class MemoryWatch {
  readonly #o: MemoryOptions;
  readonly #fibers: Fibers;
  /// How big each unit was when its agent was last told it is over the limit.
  #told = new Map<string, number>();
  /// The units told while the memory is under pressure (each once while it lasts).
  #toldPressed = new Set<string>();
  #pressedLevel: "high" | "critical" | null = null;
  #lastStop: number | null = null;
  /// Looks in a row without pressure (EASED_LOOKS).
  #eased = 0;
  /// Since when every big command is paused while the memory stays under pressure: what is paused frees nothing.
  #allPausedSince: number | null = null;
  #stopping = new Set<string>();
  /// The processes of the runtimes' commands as last seen, to know what one left behind (unitsOf's orphans).
  #remembered = new Map<number, Remembered>();
  /// Unclaimed processes already checked whose cwd was outside `orphanRoots` (cleared on pressure escalation).
  #nonOrphan = new Map<number, string>();
  #resolvedOrphanRoots: readonly string[] | null = null;
  /// The look each unit was first seen at: which command came first.
  #since = new Map<string, number>();
  #looks = 0;
  /// The commands paused under pressure (SIGSTOP), by their units' keys.
  #paused = new Map<string, { pids: number[]; label: string; session: string | null; bytes: number }>();
  /// Every process of the last look's units, and of the look before (a kill the kernel logs just after a look that
  /// no longer saw the process), with its unit: whose a process the kernel kills was.
  #seen = new Map<number, Unit>();
  #seenBefore = new Map<number, Unit>();
  #unhear: () => void = () => {};
  #inFlight: Promise<Pressure | null> | null = null;
  /// The pauses and goings-on asked so far (`pause`), one after another: one asked is done after those before it.
  #pausing: Promise<void> = Promise.resolve();
  /// Closing: nothing more is paused.
  #closed = false;
  #beforeFirstLook: (() => Promise<void>) | null;

  constructor(options: MemoryOptions) {
    this.#o = options;
    this.#fibers = new Fibers("memory", options.clock);
    this.#beforeFirstLook = options.beforeFirstLook ?? null;
  }

  async #orphanRoots(): Promise<readonly string[]> {
    const raw = this.#o.orphanRoots;
    if (raw === undefined) return [];
    if (typeof raw !== "function") return raw;
    if (this.#resolvedOrphanRoots === null) {
      const resolved = await raw().catch(() => [] as readonly string[]);
      this.#resolvedOrphanRoots = resolved;
      return resolved;
    }
    return this.#resolvedOrphanRoots;
  }

  /// Looks at once, then every WATCH_MS (PRESSED_MS under pressure) until closed: a station started again after one
  /// froze finds what still eats the memory without waiting a round.
  start(): void {
    this.#unhear = this.#o.kills?.((kill) => void this.killed(kill)) ?? (() => {});
    const next = (ms: number) =>
      this.#fibers.after(ms, async () => {
        let pressure: Pressure | null = null;
        try {
          pressure = await this.look();
        } finally {
          next(pressure === "high" || pressure === "critical" ? PRESSED_MS : WATCH_MS);
        }
      });
    next(0);
  }

  /// Lets go on what a station before this one paused and wrote down (it ended or restarted meanwhile).
  resumeSaved(pids: readonly number[]): Promise<void> {
    return this.#pause([...pids], false);
  }

  /// What is paused goes on, and has gone on (`pause`) before this ends: nothing is left stopped behind a station that
  /// ends. A look under way pauses nothing more from now (`#queue`), and what it is pausing (written down in `#paused`
  /// before it is asked) is let go on after it, in the same order; what is paused is written down as none only once it
  /// has gone on. The look itself is not waited for: it may be in a stop's grace.
  async close(): Promise<void> {
    this.#closed = true;
    this.#unhear();
    await this.#fibers.close();
    await this.#pausing;
    const paused = [...new Set([...this.#paused.values()].flatMap((p) => p.pids))];
    await this.#pause(paused, false);
    if (this.#paused.size > 0) {
      this.#paused.clear();
      await this.#save();
    }
  }

  /// Pauses or lets go on `pids` together: one `pause` (after those asked before it), else a signal each. Never throws.
  #pause(pids: number[], stop: boolean): Promise<void> {
    if (pids.length === 0) return this.#pausing;
    const pause = this.#o.pause;
    if (pause === undefined) {
      for (const pid of pids) this.#o.signal(pid, stop ? "SIGSTOP" : "SIGCONT");
      return Promise.resolve();
    }
    return (this.#pausing = this.#pausing.then(() => pause(pids, stop)).catch((error) => {
      log.warn("memory", stop ? "not paused" : "not let go on", { pids: pids.length, error: (error as Error).message });
    }));
  }

  /// Whether the watch still holds paused commands under memory pressure: new heavy station tasks wait behind them.
  /// Cleared once paused commands resume/exit or on `close()`.
  holdingQueue(): boolean {
    return this.#paused.size > 0;
  }

  #effectivePressure(pressure: Pressure | null): Pressure | null {
    return (pressure === "normal" || pressure === null) && this.#paused.size > 0 ? "high" : pressure;
  }

  /// One look: what the system says of its memory, the units, who is told, what is stopped. A look asked for while one
  /// runs is that one: two at once would tell and stop twice.
  look(): Promise<Pressure | null> {
    return (this.#inFlight ??= this.#look().finally(() => {
      this.#inFlight = null;
    }));
  }

  async #look(): Promise<Pressure | null> {
    const before = this.#beforeFirstLook;
    if (before !== null) {
      this.#beforeFirstLook = null;
      try {
        await before();
      } catch (error) {
        log.warn("memory", "before the first look", { error: (error as Error).message });
      }
    }
    const pressure = await this.#o.pressure().catch(() => null);
    const pressed = pressure === "high" || pressure === "critical";
    if (pressed) this.#o.onPressure?.(pressure);
    try {
      const escalated = pressed && (this.#pressedLevel === null || (pressure === "critical" && this.#pressedLevel !== "critical"));
      const table = await this.#o.table(pressed).catch(() => null);
      if (table === null) return pressure;
      const byPid = new Map(table.map((p) => [p.pid, p]));
      if (escalated) this.#nonOrphan.clear();
      else for (const pid of this.#nonOrphan.keys()) if (!byPid.has(pid)) this.#nonOrphan.delete(pid);
      const jobs = this.#o.jobs();
      const agents = await this.#o.agents();
      const units = unitsOf(table, jobs, agents, this.#o.self, this.#remembered);
      const roots = await this.#orphanRoots();
      if (roots.length > 0) {
        const claimed = new Set(units.flatMap((u) => u.pids));
        const { candidates, protectedPids } = detachedOrphanCandidates(table, agents, this.#o.self, claimed, this.#nonOrphan);
        if (candidates.length > 0) {
          const cwds = await this.#o.cwds(candidates).catch(() => null);
          if (cwds !== null) {
            const detached = detachedOrphanUnits(table, protectedPids, cwds, roots, this.#o.sessionAt);
            const detachedPids = new Set(detached.flatMap((u) => u.pids));
            for (const pid of candidates) {
              // Also cache candidates whose cwd could not be read (e.g. root-owned macOS WindowServer), so idle looks
              // do not respawn `lsof` every WATCH_MS; pressure escalation clears #nonOrphan to re-check them.
              if (!detachedPids.has(pid)) {
                const proc = byPid.get(pid);
                if (proc !== undefined) this.#nonOrphan.set(pid, proc.command);
              }
            }
            units.push(...detached);
          }
        }
      }
      units.sort((a, b) => b.bytes - a.bytes);
      const present = new Set(units.map((u) => u.key));
      this.#o.killFirst?.(units.flatMap((u) => u.pids));
      this.#seenBefore = this.#seen;
      this.#seen = new Map(units.flatMap((u) => u.pids.map((pid) => [pid, u] as const)));
      for (const key of this.#told.keys()) if (!present.has(key)) this.#told.delete(key);
      this.#looks++;
      for (const key of this.#since.keys()) if (!present.has(key)) this.#since.delete(key);
      for (const u of units) if (!this.#since.has(u.key)) this.#since.set(u.key, this.#looks);
      let pausedGone = false;
      for (const key of this.#paused.keys()) if (!present.has(key)) { this.#paused.delete(key); pausedGone = true; }
      if (pausedGone) await this.#save();

      const limit = limitOf(this.#o.totalBytes());
      // A shared runtime's commands need their directories only when their agents are about to be told.
      const toTell = new Set<Unit>();
      for (const u of units) {
        const last = this.#told.get(u.key);
        if (u.bytes > limit && (last === undefined || u.bytes >= last * 2)) toTell.add(u);
      }
      if (pressed) for (const u of units.slice(0, TOLD_PRESSED)) {
        if (u.bytes >= TOLD_MIN && !this.#toldPressed.has(u.key) && !this.#stopping.has(u.key)) toTell.add(u);
      }
      await this.#whose([...toTell]);
      for (const u of units) {
        const last = this.#told.get(u.key);
        if (u.bytes <= limit || (last !== undefined && u.bytes < last * 2)) continue;
        this.#told.set(u.key, u.bytes);
        this.#tell(u, `Your ${u.label} on this station uses ${gib(u.bytes)} of memory, more than an eighth of the machine's ${gib(this.#o.totalBytes())}. The station does not stop it for that: only when the machine is about to run out of memory is the largest of what the agents run here stopped.`);
      }

      this.#remember(table, units);
      if (!pressed) {
        this.#pressedLevel = null;
        this.#toldPressed.clear();
        // (an unread pressure is no ease; and one look's ease keeps how long all has been paused: a pressure that comes
        // and goes still ends in a stop)
        if (pressure === "normal") this.#eased++;
        if (this.#eased >= EASED_LOOKS) {
          this.#allPausedSince = null;
          await this.#resumeEarliest(units);
        }
        return pressure;
      }
      this.#eased = 0;
      if (escalated) {
        const fields: Record<string, unknown> = {
          pressure,
          largest: units.slice(0, TOLD_PRESSED).map((u) => [u.label, u.bytes]),
        };
        const cg = this.#o.cgroup ? await this.#o.cgroup().catch(() => null) : null;
        if (cg !== null) {
          const unitsBytes = units.reduce((sum, u) => sum + u.bytes, 0);
          const unitPids = new Set(units.flatMap((u) => u.pids));
          const unattributedProcs = table
            .filter((p) => cg.pids.has(p.pid) && !unitPids.has(p.pid) && p.bytes > 0)
            .sort((a, b) => b.bytes - a.bytes || a.pid - b.pid);
          // Sum RSS of non-unit processes in the station cgroup so `unattributedBytes` uses the same RSS basis as
          // `unitsBytes` and `largestUnattributed` (falling back to `cgroupAnonBytes - unitsBytes` if `cgroup.procs`
          // was unavailable). `cgroupAnonBytes` is logged beside them for kernel-level anonymous accounting: the station's
          // cgroup's alone, which holds no agent's processes started in a scope of their own (agent-scope.ts); those are
          // `agentsSliceBytes` (their slice's memory.current, all memory, not anonymous alone).
          const unattributedBytes =
            cg.pids.size > 0
              ? unattributedProcs.reduce((sum, p) => sum + p.bytes, 0)
              : Math.max(0, cg.anonBytes - unitsBytes);
          fields.cgroupAnonBytes = cg.anonBytes;
          if (cg.agentsBytes !== undefined) fields.agentsSliceBytes = cg.agentsBytes;
          fields.unitsBytes = unitsBytes;
          fields.unattributedBytes = unattributedBytes;
          if (unattributedBytes >= TOLD_MIN && unattributedProcs.length > 0) {
            fields.largestUnattributed = unattributedProcs
              .slice(0, TOLD_PRESSED)
              .map((p) => [`${(p.command || "a process").split("/").at(-1)} (pid ${p.pid})`, p.bytes]);
          }
        }
        log.warn("memory", "the memory is under pressure", fields);
      }
      this.#pressedLevel = pressure;
      for (const u of units.slice(0, TOLD_PRESSED)) {
        if (u.bytes < TOLD_MIN || this.#toldPressed.has(u.key) || this.#stopping.has(u.key)) continue;
        this.#toldPressed.add(u.key);
        this.#tell(u, `This station's memory is under pressure, and your ${u.label} uses ${gib(u.bytes)}, among the most of what the agents run here. New station tasks wait until it eases; if the machine is about to run out of memory, the largest is stopped.`);
      }
      await this.#queue(units, pressure);
      const now = this.#fibers.now();
      // Nothing waits on what a command left behind: the largest goes, one a look.
      const orphan = units.find((u) => u.orphan === true && u.bytes >= TOLD_MIN && !this.#stopping.has(u.key));
      if (orphan !== undefined && pressure !== "critical") {
        await this.#whose([orphan]);
        await this.#stop(orphan, `This station's memory is under pressure, so it stopped your ${orphan.label} (${gib(orphan.bytes)}): it was left running after the shell that started it ended, and nothing waits on it. End what a command starts with it (its whole process group) when its shell ends.`);
      }
      if (pressure === "critical" && (this.#lastStop === null || now - this.#lastStop >= SETTLE_MS)) {
        // What nothing waits on first, then the largest.
        const rank = (u: Unit) => (u.orphan === true ? 0 : 1);
        const largest = units
          .filter((u) => u.bytes >= TOLD_MIN && !this.#stopping.has(u.key))
          .sort((a, b) => rank(a) - rank(b) || b.bytes - a.bytes)[0];
        if (largest) {
          // A unit already told under pressure may still be the next one stopped.
          if (!toTell.has(largest)) await this.#whose([largest]);
          this.#lastStop = this.#fibers.now();
          this.#allPausedSince = null;
          await this.#stop(largest);
        }
      }
      return pressure;
    } finally {
      if (!pressed) this.#o.onPressure?.(this.#effectivePressure(pressure));
    }
  }

  /// The kernel killed `kill` for memory: its unit's agent told (the unit as the last look saw it), else only logged.
  async killed(kill: KernelKill): Promise<void> {
    const seen = this.#seen.get(kill.pid) ?? this.#seenBefore.get(kill.pid);
    // Its directory is asked of a process of it still alive: the one killed has none now.
    const u = seen === undefined ? undefined : { ...seen, pids: seen.pids.filter((pid) => pid !== kill.pid) };
    if (u !== undefined && u.session === null) u.session = this.#remembered.get(kill.pid)?.session ?? null;
    if (u !== undefined && u.pids.length > 0) await this.#whose([u]);
    log.warn("memory", "the kernel killed a process for memory", { pid: kill.pid, name: kill.name, unit: u?.key ?? null, session: u?.session ?? null });
    if (u === undefined) return;
    const free = this.#o.freeBytes?.();
    const left = free === undefined ? "" : ` The machine had ${gib(free)} free of ${gib(this.#o.totalBytes())} just after.`;
    this.#tell(u, `The machine ran out of memory and the kernel killed ${kill.name} (pid ${kill.pid}), a process of your ${u.label}.${left} If you still need it, run it again with less at once, or on another station (station_task).`);
  }

  /// The sessions of commands their runtime does not say (a runtime shared by sessions): the one whose directory each
  /// command runs in.
  async #whose(units: Unit[]): Promise<void> {
    const unknown = units.filter((u) => u.session === null && u.job === null);
    if (unknown.length === 0) return;
    const cwds = await this.#o.cwds(unknown.map((u) => u.pids[0]!)).catch(() => new Map<number, string>());
    const owners = new Map<string, string | null>();
    for (const u of unknown) {
      const dir = cwds.get(u.pids[0]!);
      if (dir === undefined) continue;
      if (!owners.has(dir)) owners.set(dir, this.#o.sessionAt(dir));
      u.session = owners.get(dir)!;
    }
  }

  #tell(u: Unit, text: string): void {
    try {
      this.#o.tell(u, text);
    } catch (error) {
      log.warn("memory", "not told", { unit: u.key, error: (error as Error).message });
    }
  }

  /// Remembers the processes of the runtimes' commands seen this look (and forgets those gone), with whose they are.
  #remember(table: readonly ProcessInfo[], units: readonly Unit[]): void {
    const alive = new Map(table.map((p) => [p.pid, p.command]));
    for (const pid of this.#remembered.keys()) if (!alive.has(pid)) this.#remembered.delete(pid);
    for (const u of units) {
      if (u.job !== null) continue;
      for (const pid of u.pids) {
        const was = this.#remembered.get(pid);
        this.#remembered.set(pid, { session: u.session ?? was?.session ?? null, command: alive.get(pid) ?? "", label: u.label });
      }
    }
  }

  /// The agents' big commands under pressure: the earliest runs on, the others wait paused. Once every one is paused
  /// and the memory stays high, going on would bring back what pressed it (a paused command frees nothing): after
  /// SETTLE_MS the largest is stopped instead, so the rest can go on. Nothing goes on while critical.
  async #queue(units: readonly Unit[], pressure: Pressure): Promise<void> {
    const big = units
      .filter((u) => u.job === null && u.orphan !== true && u.bytes >= PAUSED_MIN && !this.#stopping.has(u.key))
      .sort((a, b) => this.#since.get(a.key)! - this.#since.get(b.key)! || a.pids[0]! - b.pids[0]!);
    if (big.length === 0) {
      this.#allPausedSince = null;
      return;
    }
    const [first, ...rest] = big;
    if (this.#paused.has(first!.key) && rest.every((u) => this.#paused.has(u.key))) {
      const now = this.#fibers.now();
      this.#allPausedSince ??= now;
      const settled = this.#lastStop === null || now - this.#lastStop >= SETTLE_MS;
      if (pressure === "high" && now - this.#allPausedSince >= SETTLE_MS && settled) {
        const largest = [...big].sort((a, b) => b.bytes - a.bytes)[0]!;
        this.#allPausedSince = null;
        await this.#whose([largest]);
        this.#lastStop = this.#fibers.now();
        await this.#stop(largest, `This station's memory stayed under pressure with every large command the agents run here paused, so it stopped your ${largest.label} (${gib(largest.bytes)}), the largest: letting it go on would have run the machine out of memory. Run it again with less at once, or on another station (station_task).`);
      }
      return;
    }
    this.#allPausedSince = null;
    const waiting = rest.filter((u) => !this.#paused.has(u.key));
    if (waiting.length === 0) return;
    await this.#whose(waiting);
    for (const u of waiting) {
      if (this.#closed) break;
      // (written down as paused as it is asked, with nothing awaited between the two: closing meanwhile lets it go on)
      this.#paused.set(u.key, { pids: u.pids, label: u.label, session: u.session, bytes: u.bytes });
      await this.#pause(u.pids, true);
      log.warn("memory", "paused under pressure", { unit: u.key, label: u.label, bytes: u.bytes, session: u.session });
      this.#tell(u, `This station's memory is under pressure, so your ${u.label} (${gib(u.bytes)}) is paused (SIGSTOP) while an earlier command of the agents here runs: what the agents run on this machine queues as other stations' tasks do. It goes on by itself once the memory eases. Stop it if you no longer need it; a build or test suite need not wait, on another station (station_task).`);
    }
    await this.#save();
  }

  /// Once the pressure is gone: the earliest paused command goes on (one a look, so they do not all come back at once).
  async #resumeEarliest(units: readonly Unit[]): Promise<void> {
    if (this.#paused.size === 0) return;
    const earliest = units
      .filter((u) => this.#paused.has(u.key))
      .sort((a, b) => this.#since.get(a.key)! - this.#since.get(b.key)! || a.pids[0]! - b.pids[0]!)[0];
    if (earliest !== undefined) await this.#resume(earliest);
  }

  async #resume(u: Unit): Promise<void> {
    const paused = this.#paused.get(u.key);
    if (paused === undefined) return;
    this.#paused.delete(u.key);
    await this.#pause([...new Set([...paused.pids, ...u.pids])], false);
    log.info("memory", "goes on", { unit: u.key, label: u.label });
    this.#tell(u, `Your ${u.label}, paused while this station's memory was under pressure, goes on now (SIGCONT).`);
    await this.#save();
  }

  async #save(): Promise<void> {
    try {
      await this.#o.savePaused?.([...this.#paused.values()].flatMap((p) => p.pids));
    } catch (error) {
      log.warn("memory", "what is paused not written down", { error: (error as Error).message });
    }
  }

  async #stop(u: Unit, text?: string): Promise<void> {
    log.warn("memory", "stopping what the agents run", { unit: u.key, label: u.label, bytes: u.bytes, session: u.session, orphan: u.orphan === true });
    this.#stopping.add(u.key);
    this.#tell(u, text ?? `This station was about to run out of memory, so it stopped your ${u.label} (${gib(u.bytes)}, the largest of what the agents run here) to keep the machine up.`);
    try {
      if (u.job !== null) {
        await this.#o.stopJob(u.job);
        return;
      }
      for (const pid of u.pids) this.#o.signal(pid, "SIGTERM");
      // A paused one hears it only once it goes on (where signals pause it: `pause` ends one as it is).
      if (this.#paused.delete(u.key)) {
        if (this.#o.pause === undefined) await this.#pause(u.pids, false);
        await this.#save();
      }
      await this.#fibers.sleep(STOP_GRACE_MS);
      for (const pid of u.pids) this.#o.signal(pid, "SIGKILL");
    } catch (error) {
      log.warn("memory", "not stopped", { unit: u.key, error: (error as Error).message });
    } finally {
      this.#stopping.delete(u.key);
    }
  }
}

/// The jobs running now, as the watches see them (the resources' too, resources/watch.ts).
export type ProcessJobsLookup = { read(): ProcessJob[] | null; consider(running: number): void };
export function watchedJobs(store: Store, lookup?: ProcessJobsLookup): WatchedJob[] {
  const indexed = lookup?.read() ?? null;
  if (indexed !== null) return indexed.map((j) => ({ id: j.id, session: j.sessionKey, pgid: j.pgid, label: named(j) }));
  const running = store.jobsRunning();
  lookup?.consider(running.length);
  return running.flatMap((j) => (j.pgid !== null ? [{ id: j.id, session: j.sessionKey, pgid: j.pgid, label: named(j) }] : []));
}

/// The session of `sessions` whose directory (its workspace, or where it runs) holds `dir`, the deepest; null for none.
function sessionIn(sessions: { key: string; workspace: string; cwd: string | null }[], dir: string): string | null {
  let best: { key: string; length: number } | null = null;
  for (const s of sessions) {
    for (const root of [s.workspace, s.cwd]) {
      if (!root || !(dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`))) continue;
      if (best === null || root.length > best.length) best = { key: s.key, length: root.length };
    }
  }
  return best?.key ?? null;
}

/// Which session each runner id is (a runner is a session's, its id made of the session's key, or a profile's, shared
/// by its sessions). If the shared lookup is not ready, keep the immediate answer used before while it is prepared.
export type RunnerNameLookup = (runners: readonly { id: string; part: string }[]) => Map<string, string> | "fallback";

export function runnerSessions(store: Store, lookup?: RunnerNameLookup): (ids: string[]) => Map<string, string> {
  let all: Map<string, string> | null = null;
  const unnamed = new Set<string>();
  const of = (sessions: { key: string }[]) => {
    const whose = new Map<string, string>();
    for (const s of sessions) for (const kind of RUNTIME_KINDS) whose.set(runnerId(kind, s.key), s.key);
    return whose;
  };
  return (ids) => {
    if (ids.length === 0) { lookup?.([]); return new Map(); }
    if (lookup !== undefined) {
      const runners = ids.flatMap((id) => {
        const kind = RUNTIME_KINDS.find((k) => id.startsWith(`${k}-`));
        return kind === undefined ? [] : [{ id, part: id.slice(kind.length + 1) }];
      });
      if (runners.length === 0) { lookup([]); return new Map(); }
      const named = lookup(runners);
      if (named !== "fallback") return named;
    }
    const whose = of(store.liveSessions());
    const rest = ids.filter((id) => !whose.has(id));
    if (rest.some((id) => !unnamed.has(id) && !all?.has(id))) {
      all = of(store.listSessions());
      for (const id of rest) if (!all.has(id)) unnamed.add(id);
    }
    for (const id of rest) {
      const key = all?.get(id);
      if (key !== undefined) whose.set(id, key);
    }
    return whose;
  };
}

/// The runners alive (<data>/run/runners), each with its session (`whose`: runnerSessions).
export async function runnersWithSessions(data: string, whose: (ids: string[]) => Map<string, string>): Promise<(RunnerInfo & { session: string | null })[]> {
  const runners = await liveRunners(data);
  const named = whose(runners.map((r) => r.id));
  return runners.map((r) => ({ ...r, session: named.get(r.id) ?? null }));
}

/// The watch as the station runs it: over its jobs (`jobs`' store) and the commands of its runtimes (the runners of
/// before and now, <data>/run/runners), on this machine's memory.
export function liveMemory(o: { data: string; store: Store; jobs: Jobs; notify: (session: string, text: string) => void; clock?: Clock.Clock; runnerNames?: RunnerNameLookup;
  directory?: (dir: string) => DirectorySession | null; processJobs?: ProcessJobsLookup }): MemoryWatch {
  const { store } = o;
  const whose = runnerSessions(store, o.runnerNames);
  // A directory none of the sessions shown has, and whose it is among every session ever (none: null): a session made
  // since is shown, found among those first.
  const found = new Map<string, string | null>();
  const elsewhere = (dir: string): string | null => {
    if (!found.has(dir)) found.set(dir, sessionIn(store.listSessions(), dir));
    return found.get(dir)!;
  };
  // What a station before this one paused and wrote down goes on before the first look (resumePausedBefore).
  const pausedFile = join(o.data, "run", "paused-commands.json");
  const watch = new MemoryWatch({
    clock: o.clock,
    pressure: () => platform.memoryPressure(),
    // (the queue told each reading after pause state settles, so new tasks never jump ahead of paused commands)
    onPressure: (pressure) => o.jobs.memorySeen(pressure),
    table: (exact) => platform.processTable(exact),
    totalBytes: () => totalmem(),
    cwds: (pids) => platform.cwds(pids),
    jobs: () => watchedJobs(store, o.processJobs),
    agents: async () => (await runnersWithSessions(o.data, whose)).map((r) => ({ pid: r.pid, runner: r.runner, session: r.session })),
    // Among the sessions shown first; every session ever only for a directory none of them has (an archived one's),
    // and what that found kept: under memory pressure (the whole while on a station) the watch looks every few seconds, and
    // every session read each time held the main thread 3.2 s (2026-11-02).
    sessionAt: (dir) => {
      const match = o.directory?.(dir);
      if (match === null || match === undefined) return sessionIn(store.liveSessions(), dir) ?? elsewhere(dir);
      if (match.live) return match.key;
      if (!found.has(dir)) found.set(dir, match.key);
      return found.get(dir)!;
    },
    tell: (unit, text) => {
      const job = unit.job !== null ? store.getJob(unit.job) : null;
      // Another station's task: its notices, which go back to the session that asked for it (jobs/remote.ts).
      if (job !== null && job.sessionKey.startsWith("remote:")) store.addJobNotice(job.id, text);
      else if (unit.session !== null) o.notify(unit.session, text);
    },
    stopJob: async (id) => void (await o.jobs.stop(id)),
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {}
    },
    ...(platform.os === "windows" ? { pause: runnerPause(async (args) => {
      try {
        await runFile(await runnerBinarySoon(), args, { windowsHide: true, timeout: PAUSE_WAIT_MS });
        return 0;
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return typeof code === "number" ? code : null;
      }
    }) } : {}),
    self: process.pid,
    orphanRoots: async () => {
      const realData = await realpath(o.data).catch(() => null);
      const bases = realData !== null && realData !== o.data ? [o.data, realData] : [o.data];
      const out = new Set<string>();
      for (const base of bases) {
        for (const dir of [join(base, "sessions"), join(base, "remote")]) {
          out.add(dir);
          const real = await realpath(dir).catch(() => null);
          if (real !== null) out.add(real);
        }
      }
      return [...out];
    },
    ...(platform.os === "linux" ? { kills: kernelKills, killFirst: oomFirst(), cgroup: readSelfCgroupMemory } : {}),
    freeBytes: () => freemem(),
    savePaused: async (pids) => {
      if (pids.length === 0) await rm(pausedFile, { force: true });
      else await writeFile(pausedFile, JSON.stringify(pids));
    },
    beforeFirstLook: () => resumePausedBefore(pausedFile, (pids) => watch.resumeSaved(pids)),
  });
  return watch;
}

/// How long one pause or going-on through the runner may take (a station that ends waits for it).
export const PAUSE_WAIT_MS = 5000;
/// The most pids one runner call is given: a command line holds 32767 characters on Windows.
export const PAUSE_PIDS_MOST = 1000;

/// Pausing on Windows, which has no SIGSTOP or SIGCONT (Node's `process.kill` with them pauses nothing): the runner
/// suspends or resumes every thread of each process (`stillfail-runner --suspend|--resume <pid>…`, NtSuspendProcess),
/// a unit's processes in one call of `run` (its exit code; null when it did not start or was ended at its deadline),
/// PAUSE_PIDS_MOST at most a call. A call that fails is said in the log; the others still go.
export function runnerPause(run: (args: string[]) => Promise<number | null>): (pids: number[], stop: boolean) => Promise<void> {
  return async (pids, stop) => {
    for (let at = 0; at < pids.length; at += PAUSE_PIDS_MOST) {
      const args = [stop ? "--suspend" : "--resume", ...pids.slice(at, at + PAUSE_PIDS_MOST).map(String)];
      const code = await run(args).catch(() => null);
      if (code !== 0) log.warn("memory", stop ? "the runner did not pause all" : "the runner did not let all go on", { pids: args.length - 1, code });
    }
  };
}

/// Lets go on what a station before this one paused and wrote down in `file` (it ended or restarted before it let
/// them), then removes the file: before the first look, so it never lets go or removes what this station pauses.
export async function resumePausedBefore(file: string, resume: (pids: number[]) => void | Promise<void>): Promise<void> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return;
  }
  try {
    const pids = JSON.parse(text) as unknown;
    if (Array.isArray(pids)) await resume(pids.filter((pid): pid is number => Number.isInteger(pid) && pid > 1));
  } catch (error) {
    log.warn("memory", "what was paused not read", { error: (error as Error).message });
  }
  await rm(file, { force: true });
}

/// The processes the kernel kills for memory from now on, as it logs them (Linux's /dev/kmsg, read by `cat`: a read of
/// it waits for the next record, which would hold one of Node's file threads the whole while). What was logged before
/// the station started is passed over, and what was heard already when `cat` is started again. `cat` ends when the
/// kernel's ring overwrote records it had not read yet (EPIPE): it is started again, a while later each time it ends at
/// once. Where the kernel's log is not readable (`kernel.dmesg_restrict`), nothing is heard.
export function kernelKills(heard: (kill: KernelKill) => void): () => void {
  let child: ReturnType<typeof spawn> | null = null;
  let ended = false;
  let cancel: () => void = () => {};
  let heardTo = 0;
  let quick = 0;
  const notRead = (why: Record<string, unknown>) => log.info("memory", "the kernel's log is not read: its OOM kills are not told", why);
  const follow = () => {
    if (ended) return;
    let records = 0;
    let said = "";
    const cat = spawn("cat", ["/dev/kmsg"], { stdio: ["ignore", "pipe", "pipe"] });
    child = cat;
    // (heard before its streams: one not started (ENFILE, EMFILE) has none, and its error told to none ends the station)
    cat.on("error", (error) => notRead({ error: error.message }));
    cat.on("close", (code) => {
      child = null;
      if (ended) return;
      if (/not permitted|permission denied|no such file/i.test(said)) return notRead({ code, said: said.trim().slice(0, 200) });
      quick = records > 0 ? 0 : quick + 1;
      if (quick > 5) return notRead({ code, said: said.trim().slice(0, 200), again: quick });
      // timer: a retry after a failure, with a backoff
      cancel = wall.after(1000 * 2 ** quick, follow);
    });
    cat.stderr?.on("data", (b: Buffer) => (said += b.toString()));
    if (cat.stdout) createInterface({ input: cat.stdout }).on("line", (record) => {
      records++;
      const kill = kmsgKill(record);
      if (kill === null || kill.usec <= heardTo) return;
      heardTo = kill.usec;
      heard({ pid: kill.pid, name: kill.name });
    });
  };
  void readFile("/proc/uptime", "utf8").then((uptime) => {
    heardTo = Number(uptime.split(" ")[0]) * 1e6;
    follow();
  }, (error) => notRead({ error: (error as Error).message }));
  return () => {
    ended = true;
    cancel();
    child?.kill();
  };
}

/// Raises each process given to OOM_FIRST (/proc/<pid>/oom_score_adj: raising one's own processes needs no privilege),
/// each once while it lives; one already higher is left as it is (Chrome's renderers set their own).
export function oomFirst(): (pids: number[]) => void {
  const done = new Set<number>();
  return (pids) => {
    const now = new Set(pids);
    for (const pid of done) if (!now.has(pid)) done.delete(pid);
    for (const pid of now) {
      if (done.has(pid)) continue;
      done.add(pid);
      const file = `/proc/${pid}/oom_score_adj`;
      void readFile(file, "utf8").then(
        (adj) => (Number(adj.trim()) < OOM_FIRST ? writeFile(file, String(OOM_FIRST)) : undefined),
        () => undefined,
      ).catch(() => undefined);
    }
  };
}
