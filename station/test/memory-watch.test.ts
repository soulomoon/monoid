// The watch over the memory of what the agents run (jobs/memory.ts): what a unit is, who is told when, and that only a
// machine about to run out of memory has anything stopped (the largest, one at a time). The process table, the
// system's pressure and the signals are the test's; time is a TestClock.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { Pressure } from "../src/jobs/admit.ts";
import {
  MemoryWatch,
  SETTLE_MS,
  STOP_GRACE_MS,
  type Unit,
  cgroupV2Path,
  detachedOrphanCandidates,
  detachedOrphanUnits,
  kmsgKill,
  limitOf,
  parseCgroupAnon,
  parseCgroupPids,
  unitsOf,
} from "../src/jobs/memory.ts";
import { type Line, hearLines } from "../src/ops/log.ts";
import type { ProcessInfo } from "../src/platform/index.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumePausedBefore } from "../src/jobs/memory.ts";
import { platform } from "../src/platform/index.ts";
import { type Bound, pageSizeReader, procScanner, sharedBounded } from "../src/platform/unix.ts";
import {
  fieldOrNull,
  parseAuxvPageSize,
  parseProcStat,
  parsePs,
  parseTopMem,
  pressureOfAvailable,
  pressureOfLevel,
  pressureOfMemoryPsi,
  pressureOfSwap,
  pressureOfSwaplessAnon,
  psiAvg10,
  swapUsedOf,
  swapoutsOf,
  worsePressure,
} from "../src/platform/text.ts";

const GiB = 1024 ** 3;
const p = (pid: number, ppid: number, pgid: number, gib: number, command = "node"): ProcessInfo => ({ pid, ppid, pgid, bytes: gib * GiB, command });

const scopes: Scope.Closeable[] = [];
after(async () => {
  for (const scope of scopes) await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
});

test("a unit is a job's group and what it started, or one command a runtime started; the runtime itself is none", () => {
  const table = [
    p(1, 0, 1, 0, "launchd"),
    p(10, 1, 10, 0.2, "stillfail-station"),
    // A runner, its runtime (claude), two commands it runs: a shell running a build, and an MCP server.
    p(20, 1, 20, 0, "stillfail-runner"),
    p(21, 20, 20, 0.5, "claude"),
    p(22, 21, 22, 0.1, "/bin/zsh"),
    p(23, 22, 22, 3, "/usr/bin/zig"),
    p(24, 21, 24, 0.3, "mcp"),
    // A job: its shell, a server it started that left its parent behind (still in its group).
    p(30, 1, 30, 0.1, "sh"),
    p(31, 30, 30, 1, "cargo"),
    p(32, 1, 30, 2, "server"),
    // Someone else's.
    p(40, 1, 40, 9, "Xcode"),
  ];
  const units = unitsOf(table, [{ id: "job_1", session: "s1", pgid: 30, label: 'Job "build" (job_1)' }], [{ pid: 21, session: "s2" }], 10);
  assert.deepEqual(
    units.map((u) => [u.key, u.session, u.pids.sort((a, b) => a - b), Math.round((u.bytes / GiB) * 10) / 10]),
    [
      ["job:job_1", "s1", [30, 31, 32], 3.1],
      ["pid:22", "s2", [22, 23], 3.1],
      ["pid:24", "s2", [24], 0.3],
    ],
  );
  assert.equal(units[1]!.label, "command zig (pid 22)");
});

test("the swap says what the memory used leaves out (macOS)", () => {
  // 66 GiB swapped on a 64 GiB machine with pages still going out: critical; a quarter: high; swap kept from before while
  // nothing goes out says nothing.
  assert.equal(pressureOfSwap(66 * GiB, 64 * GiB, 5000), "critical");
  assert.equal(pressureOfSwap(20 * GiB, 64 * GiB, 5000), "high");
  assert.equal(pressureOfSwap(8 * GiB, 64 * GiB, 5000), "normal");
  assert.equal(pressureOfSwap(66 * GiB, 64 * GiB, 0), "normal");
  assert.equal(pressureOfSwap(66 * GiB, 64 * GiB, null), null);
  assert.equal(worsePressure("normal", "critical"), "critical");
  assert.equal(worsePressure("high", null), "high");
  assert.equal(swapoutsOf("Pages free: 1.\nSwapouts:                                  375142124.\n"), 375142124);
  assert.equal(swapUsedOf("total = 68608.00M  used = 66279.69M  free = 2328.31M  (encrypted)"), 69499292221);
});

test("Linux /proc/pressure/memory (PSI) catches reclaim thrashing that MemAvailable misses", () => {
  const psi = (full: number, some = full + 10) =>
    `some avg10=${some.toFixed(2)} avg60=5.00 avg300=2.00 total=1000\nfull avg10=${full.toFixed(2)} avg60=4.00 avg300=1.00 total=500\n`;
  assert.equal(psiAvg10(psi(22.3, 35.6), "full"), 22.3);
  assert.equal(psiAvg10(psi(22.3, 35.6), "some"), 35.6);
  assert.equal(psiAvg10(null, "full"), null);
  assert.equal(psiAvg10("some avg10=1.00\n", "full"), null);
  // Healthy busy box: low PSI is normal even when available RAM is under 25%.
  assert.equal(pressureOfMemoryPsi(psi(0.29, 0.37), 2 * GiB, 24 * GiB), "normal");
  // MemAvailable at 8% reads only high, yet 12% full stall is high and 22.3% full stall escalates to critical.
  assert.equal(pressureOfMemoryPsi(psi(12), 2 * GiB, 24 * GiB), "high");
  assert.equal(pressureOfMemoryPsi(psi(22.3), 2 * GiB, 24 * GiB), "critical");
  assert.equal(worsePressure(pressureOfAvailable(2 * GiB, 24 * GiB), pressureOfMemoryPsi(psi(22.3), 2 * GiB, 24 * GiB)), "critical");
  // Plenty of available RAM (>= 25%): moderate PSI does not false-trigger, while severe (>= 50% full) is critical.
  assert.equal(pressureOfMemoryPsi(psi(22.3), 8 * GiB, 24 * GiB), "normal");
  assert.equal(pressureOfMemoryPsi(psi(50), 8 * GiB, 24 * GiB), "critical");
  // Unknown available/total still honors PSI thresholds; missing PSI falls back cleanly to MemAvailable.
  assert.equal(pressureOfMemoryPsi(psi(20), null, null), "critical");
  assert.equal(worsePressure(pressureOfAvailable(2 * GiB, 24 * GiB), pressureOfMemoryPsi(null, 2 * GiB, 24 * GiB)), "high");
});

test("PSI `some` catches the station's own thread stuck in reclaim while `full` stays low (many cores)", () => {
  const psi = (full: number, some: number) =>
    `some avg10=${some.toFixed(2)} avg60=5.00 avg300=2.00 total=1000\nfull avg10=${full.toFixed(2)} avg60=4.00 avg300=1.00 total=500\n`;
  // Tight (8% available): some alone decides once full is low.
  assert.equal(pressureOfMemoryPsi(psi(1, 29), 2 * GiB, 24 * GiB), "normal");
  assert.equal(pressureOfMemoryPsi(psi(1, 30), 2 * GiB, 24 * GiB), "high");
  assert.equal(pressureOfMemoryPsi(psi(1, 60), 2 * GiB, 24 * GiB), "critical");
  // The worse of full and some.
  assert.equal(pressureOfMemoryPsi(psi(22, 31), 2 * GiB, 24 * GiB), "critical");
  assert.equal(pressureOfMemoryPsi(psi(12, 61), 2 * GiB, 24 * GiB), "critical");
  assert.equal(pressureOfMemoryPsi(psi(12, 10), 2 * GiB, 24 * GiB), "high");
  // Plenty available: some says nothing; only severe full does.
  assert.equal(pressureOfMemoryPsi(psi(1, 60), 8 * GiB, 24 * GiB), "normal");
  assert.equal(pressureOfMemoryPsi(psi(50, 1), 8 * GiB, 24 * GiB), "critical");
  // Only one line there: that line decides; neither: unknown.
  assert.equal(pressureOfMemoryPsi("some avg10=65.00 avg60=1.00 avg300=1.00 total=1\n", null, null), "critical");
  assert.equal(pressureOfMemoryPsi("full avg10=12.00 avg60=1.00 avg300=1.00 total=1\n", null, null), "high");
  assert.equal(pressureOfMemoryPsi("", null, null), null);
});

test("a swapless Linux machine is pressed by memory nothing can page out (AnonPages + Shmem), whatever MemAvailable says", () => {
  // In /proc/meminfo's kB, as memoryPressure passes them.
  const kB = (gib: number) => Math.round((gib * GiB) / 1024);
  const total = 100;
  assert.equal(pressureOfSwaplessAnon(79, 0, 0, total), "normal");
  assert.equal(pressureOfSwaplessAnon(80, 0, 0, total), "high");
  assert.equal(pressureOfSwaplessAnon(87, 0, 0, total), "high");
  assert.equal(pressureOfSwaplessAnon(88, 0, 0, total), "critical");
  // Shmem is not in AnonPages: the two add up.
  assert.equal(pressureOfSwaplessAnon(70, 10, 0, total), "high");
  assert.equal(pressureOfSwaplessAnon(78, 10, 0, total), "critical");
  assert.equal(pressureOfSwaplessAnon(79, null, 0, total), "normal");
  // The machine that froze: 21.01 GiB, no swap, 2.00 GiB Shmem.
  assert.equal(pressureOfSwaplessAnon(kB(16.06), kB(2.0), 0, kB(21.01)), "high");
  assert.equal(pressureOfSwaplessAnon(kB(16.57), kB(2.0), 0, kB(21.01)), "critical");
  // With swap, or a field missing or malformed: nothing to say.
  assert.equal(pressureOfSwaplessAnon(95, 0, 1, total), null);
  assert.equal(pressureOfSwaplessAnon(95, 0, null, total), null);
  assert.equal(pressureOfSwaplessAnon(null, 0, 0, total), null);
  assert.equal(pressureOfSwaplessAnon(-1, 0, 0, total), null);
  assert.equal(pressureOfSwaplessAnon(95, 0, 0, null), null);
  assert.equal(pressureOfSwaplessAnon(95, 0, 0, 0), null);
  // Read off /proc/meminfo the way memoryPressure reads it.
  const info = `MemTotal:       ${kB(21.01)} kB\nMemAvailable:   ${kB(2.5)} kB\nAnonPages:      ${kB(16.57)} kB\nShmem:          ${kB(2.0)} kB\nSwapTotal:             0 kB\n`;
  assert.equal(pressureOfSwaplessAnon(fieldOrNull(info, "AnonPages"), fieldOrNull(info, "Shmem"), fieldOrNull(info, "SwapTotal"), fieldOrNull(info, "MemTotal")), "critical");
  assert.equal(pressureOfAvailable(fieldOrNull(info, "MemAvailable"), fieldOrNull(info, "MemTotal")), "normal");
});

test("a /proc/<pid>/stat line reads as ps would say its process", () => {
  const rest = (ppid: number, pgid: number, rss: string) =>
    `S ${ppid} ${pgid} ${pgid} 0 -1 4194560 1000 0 0 0 10 5 0 0 20 0 12 0 123456 987654321 ${rss} 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0`;
  assert.deepEqual(parseProcStat(`4242 (node) ${rest(4200, 4242, "2560")}\n`, 4096), { pid: 4242, ppid: 4200, pgid: 4242, bytes: 2560 * 4096, command: "node" });
  // A name with spaces and parentheses of its own: the last ")" ends it.
  assert.deepEqual(parseProcStat(`77 (Web Content (2)) ${rest(1, 70, "10")}`, 16384), { pid: 77, ppid: 1, pgid: 70, bytes: 10 * 16384, command: "Web Content (2)" });
  assert.deepEqual(parseProcStat(`78 (a) b\nc) ${rest(1, 78, "1")}`, 4096)?.command, "a) b\nc");
  // Cut short, malformed, or a negative rss: none.
  assert.equal(parseProcStat("4242 (node) S 4200 4242", 4096), null);
  assert.equal(parseProcStat(`4242 node ${rest(4200, 4242, "1")}`, 4096), null);
  assert.equal(parseProcStat(`x (node) ${rest(4200, 4242, "1")}`, 4096), null);
  assert.equal(parseProcStat(`4242 (node) ${rest(4200, 4242, "-1")}`, 4096), null);
  assert.equal(parseProcStat(`4242 (node) ${rest(4200, 4242, "1")}`, 0), null);
  assert.equal(parseProcStat("", 4096), null);
});

test("the process table holds this process with its memory", { skip: process.platform === "win32" ? "no process table on Windows" : false }, async () => {
  const table = await platform.processTable(false);
  assert.ok(table !== null && table.length > 1);
  const self = table.find((p) => p.pid === process.pid);
  assert.ok(self !== undefined, "this process is in it");
  assert.equal(self.ppid, process.ppid);
  assert.ok(self.bytes > 0);
});

/// A bound the test ends: each wait given up when `expire()` is called.
function bounds() {
  const waiting: (() => void)[] = [];
  const bound: Bound = (what) => Promise.race([what, new Promise<never>((_, reject) => void waiting.push(() => reject(new Error("late"))))]);
  return { bound, expire: () => waiting.splice(0).forEach((f) => f()) };
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("a /proc scan given up on starts no further batch, and the next caller waits on it rather than reading /proc again", async () => {
  const pids = Array.from({ length: 130 }, (_, i) => String(1000 + i));
  const held: (() => void)[] = [];
  let hold = true;
  let reads = 0;
  const stat = (pid: string) => `${pid} (sh) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 1 3 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`;
  const io = {
    list: async () => [...pids, "self", "meminfo"],
    stat: (pid: string) => {
      reads++;
      return hold ? new Promise<string>((resolve) => void held.push(() => resolve(stat(pid)))) : Promise.resolve(stat(pid));
    },
    pageSize: async () => 4096,
  };
  const { bound, expire } = bounds();
  const table = sharedBounded(procScanner(io), bound);
  const first = table();
  await flush();
  assert.equal(reads, 64, "one batch at a time");
  expire();
  assert.equal(await first, null);
  const second = table();
  await flush();
  expire();
  assert.equal(await second, null);
  assert.equal(reads, 64, "the second caller started no read of its own");
  // The stuck batch comes back: the scan was given up on, so no next batch starts.
  hold = false;
  held.splice(0).forEach((f) => f());
  await flush();
  assert.equal(reads, 64);
  // Once it is over, a caller starts a scan of its own.
  const third = await table();
  assert.equal(third?.value?.length, 130);
  assert.equal(reads, 64 + 130);
});

test("a /proc scan given up on answers null to whoever waited on it too, stuck in its last batch or not", async () => {
  const stat = (pid: string) => `${pid} (sh) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 1 3 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0`;
  for (const count of [2, 130]) {
    let pids = Array.from({ length: count }, (_, i) => String(123 + i));
    const held: (() => void)[] = [];
    let hold = true;
    let reads = 0;
    const io = {
      list: async () => pids,
      stat: (pid: string) => {
        reads++;
        return hold ? new Promise<string>((resolve) => void held.push(() => resolve(stat(pid)))) : Promise.resolve(stat(pid));
      },
      pageSize: async () => 4096,
    };
    const { bound, expire } = bounds();
    const table = sharedBounded(procScanner(io), bound);
    const first = table();
    await flush();
    expire();
    assert.equal(await first, null);
    // A second caller joins, not timed out; the stuck read then comes back.
    const second = table();
    await flush();
    hold = false;
    held.splice(0).forEach((f) => f());
    assert.equal(await second, null, `${count} processes: no stale table, and no { value: null } that would start ps`);
    assert.equal(reads, Math.min(count, 64), "no next batch");
    // A fresh scan reads the table as it is now.
    pids = ["999"];
    const third = await table();
    assert.deepEqual(third?.value?.map((p) => p.pid), [999]);
  }
});

test("a command for the process table stuck past its signal answers null in time, and none is started beside it", async () => {
  let started = 0;
  const { bound, expire } = bounds();
  const ps = sharedBounded(() => {
    started++;
    return new Promise<string>(() => {});
  }, bound);
  const first = ps();
  expire();
  assert.equal(await first, null);
  const second = ps();
  await flush();
  expire();
  assert.equal(await second, null);
  assert.equal(started, 1);
});

test("the page size is read off /proc/self/auxv, and only a size read is kept", async () => {
  const auxv = (pairs: [number, number][], word: 4 | 8, le: boolean) => {
    const view = new DataView(new ArrayBuffer(pairs.length * 2 * word));
    pairs.forEach(([type, value], i) => {
      for (const [at, v] of [[i * 2 * word, type], [(i * 2 + 1) * word, value]] as const) {
        if (word === 8) view.setBigUint64(at, BigInt(v), le);
        else view.setUint32(at, v, le);
      }
    });
    return new Uint8Array(view.buffer);
  };
  const real: [number, number][] = [[33, 0x7ffd0000], [16, 0xbfebfbff], [6, 4096], [17, 100], [0, 0]];
  assert.equal(parseAuxvPageSize(auxv(real, 8, true), 8, true), 4096);
  assert.equal(parseAuxvPageSize(auxv([[16, 1], [6, 16384], [0, 0]], 8, false), 8, false), 16384);
  assert.equal(parseAuxvPageSize(auxv([[16, 1], [6, 65536], [0, 0]], 4, true), 4, true), 65536);
  // Absent, after AT_NULL, cut short, or no page size: none.
  assert.equal(parseAuxvPageSize(auxv([[16, 1], [0, 0]], 8, true), 8, true), null);
  assert.equal(parseAuxvPageSize(auxv([[16, 1], [0, 0], [6, 4096]], 8, true), 8, true), null);
  assert.equal(parseAuxvPageSize(auxv([[16, 1], [6, 4096]], 8, true).slice(0, 28), 8, true), null);
  assert.equal(parseAuxvPageSize(auxv([[6, 3000], [0, 0]], 8, true), 8, true), null);
  assert.equal(parseAuxvPageSize(auxv([[6, 2 ** 32], [0, 0]], 8, true), 8, true), null);
  assert.equal(parseAuxvPageSize(new Uint8Array(0), 8, true), null);
  // Nothing read: 4096 for now, asked again next time; once read, kept.
  let auxvOk = false;
  let asked = 0;
  const size = pageSizeReader({
    auxv: async () => {
      asked++;
      if (!auxvOk) throw new Error("EACCES");
      return auxv([[6, 65536], [0, 0]], 8, true);
    },
    getconf: async () => "not a number\n",
  }, 8, true);
  assert.equal(await size(), 4096);
  auxvOk = true;
  assert.equal(await size(), 65536);
  assert.equal(await size(), 65536);
  assert.equal(asked, 2);
  // getconf when auxv says nothing.
  const viaGetconf = pageSizeReader({ auxv: async () => new Uint8Array(0), getconf: async () => "16384\n" }, 8, true);
  assert.equal(await viaGetconf(), 16384);
});

test("what the machines say reads", () => {
  assert.equal(fieldOrNull("Anonymous pages: 0.\n", "Anonymous pages"), 0);
  assert.equal(fieldOrNull("Anonymous pages: 123.\n", "Anonymous pages"), 123);
  assert.equal(fieldOrNull("Anonymous pages: unknown\n", "Anonymous pages"), null);
  assert.equal(fieldOrNull("Pages wired down: 123.\n", "Anonymous pages"), null);
  assert.equal(pressureOfLevel("1\n"), "normal");
  // Level 1 still catches memory exhaustion when available RAM falls below 10% / 4% (e.g. 14 GiB macOS VM).
  assert.equal(pressureOfLevel("1", 4 * GiB, 14 * GiB), "normal");
  assert.equal(pressureOfLevel("1", 1 * GiB, 14 * GiB), "high");
  assert.equal(pressureOfLevel("1", 80 * 1024 ** 2, 14 * GiB), "critical");
  assert.equal(pressureOfLevel("2"), "high");
  // Warn with a quarter of the memory available is not pressure (#4355); with under a tenth it is.
  assert.equal(pressureOfLevel("2", 6, 24), "normal");
  assert.equal(pressureOfLevel("2", 2, 24), "high");
  assert.equal(pressureOfLevel("4", 20, 24), "critical");
  assert.equal(pressureOfLevel("4"), "critical");
  assert.equal(pressureOfLevel(""), null);
  assert.equal(pressureOfAvailable(50, 100), "normal");
  assert.equal(pressureOfAvailable(9, 100), "high");
  assert.equal(pressureOfAvailable(3, 100), "critical");
  assert.equal(pressureOfAvailable(1, 0), null);
  assert.equal(pressureOfAvailable(fieldOrNull("MemTotal: 100 kB\n", "MemAvailable"), 100), null);
  assert.equal(pressureOfAvailable(0, null), null);
  assert.equal(pressureOfAvailable(101, 100), null);
  assert.deepEqual(parsePs("  1     0     1  1024 /sbin/launchd\n99705 99451 99705 27 node a b\n"), [
    { pid: 1, ppid: 0, pgid: 1, bytes: 1024 * 1024, command: "/sbin/launchd" },
    { pid: 99705, ppid: 99451, pgid: 99705, bytes: 27 * 1024, command: "node a b" },
  ]);
  const top = parseTopMem("Processes: 699 total\nPID    MEM\n99705  27M\n95698  3056K\n95445  2873M+\n100 1.5G-\n7 12B\n");
  assert.deepEqual([...top], [[99705, 27 * 1024 ** 2], [95698, 3056 * 1024], [95445, 2873 * 1024 ** 2], [100, 1.5 * GiB], [7, 12]]);
});

type Rig = ReturnType<typeof rig>;

function rig() {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const state = { pressure: "normal" as Pressure, table: [] as ProcessInfo[], exact: [] as boolean[], cwds: 0, owners: 0 };
  const told: [string | null, string][] = [];
  const signals: [number, string][] = [];
  const stoppedJobs: string[] = [];
  const watch = new MemoryWatch({
    clock,
    pressure: async () => state.pressure,
    table: async (exact) => {
      state.exact.push(exact);
      return state.table;
    },
    totalBytes: () => 64 * GiB,
    cwds: async (pids) => { state.cwds++; return new Map(pids.map((pid) => [pid, `/sessions/s9/workspace/sub`])); },
    jobs: () => [{ id: "job_1", session: "remote:x", pgid: 30, label: 'Job "build" (job_1)' }],
    // A runtime of one session's, and one shared by sessions (codex's host).
    agents: async () => [{ pid: 21, session: "s2" }, { pid: 51, session: null }],
    sessionAt: (dir) => { state.owners++; return dir.startsWith("/sessions/s9/workspace") ? "s9" : null; },
    tell: (u: Unit, text) => void told.push([u.job ?? u.session, text]),
    stopJob: async (id) => void stoppedJobs.push(id),
    signal: (pid, signal) => void signals.push([pid, signal]),
    self: 10,
  });
  return { watch, clock, state, told, signals, stoppedJobs };
}

const tables = {
  /// A job of 3 GiB, a command of 9 GiB, a codex command of 1 GiB.
  some: (build = 9) => [
    p(21, 20, 20, 0.5, "claude"),
    p(22, 21, 22, 0.1, "zsh"),
    p(23, 22, 22, build, "zig"),
    p(30, 1, 30, 3, "sh"),
    p(51, 50, 50, 0.4, "codex"),
    p(52, 51, 52, 1, "pnpm"),
  ],
};

test("much memory is told to its agent, again when it doubles; nothing is stopped for it", async () => {
  const r = rig();
  r.state.table = tables.some();
  await r.watch.look();
  // The limit on 64 GiB is 8 GiB: the 9 GiB command is told, the 3 GiB job not.
  assert.equal(limitOf(64 * GiB), 8 * GiB);
  assert.deepEqual(r.told.map(([who]) => who), ["s2"]);
  assert.match(r.told[0]![1], /command zig \(pid 22\) on this station uses 9\.1 GiB/);
  await r.watch.look();
  assert.equal(r.told.length, 1, "told once");
  r.state.table = tables.some(19);
  await r.watch.look();
  assert.equal(r.told.length, 2, "again, as it doubled");
  assert.deepEqual(r.signals, []);
  assert.deepEqual(r.stoppedJobs, []);
  assert.deepEqual(r.state.exact, [false, false, false], "resident memory is enough while there is no pressure");
});

test("under pressure the largest few are told once, and still nothing is stopped", async () => {
  const r = rig();
  r.state.table = tables.some(4);
  r.state.pressure = "high";
  await r.watch.look();
  await r.watch.look();
  assert.deepEqual(r.told.map(([who]) => who), ["s2", "job_1", "s9"], "the codex command's session found by its directory");
  assert.match(r.told[0]![1], /memory is under pressure/);
  // (pnpm, 1 GiB, is under PAUSED_MIN: it runs on beside zig)
  assert.deepEqual(r.signals, []);
  assert.deepEqual(r.state.exact, [true, true], "read exactly under pressure");
  // Eased, and again under pressure: told again.
  r.state.pressure = "normal";
  await r.watch.look();
  r.state.pressure = "high";
  await r.watch.look();
  assert.equal(r.told.length, 6);
});

test("under pressure the agents' big commands queue: one runs, the rest wait paused and go on in their order once it eases", async () => {
  const r = rig();
  const saved: number[][] = [];
  const watch = new MemoryWatch({
    pressure: async () => r.state.pressure, table: async () => r.state.table, totalBytes: () => 64 * GiB,
    cwds: async () => new Map(), jobs: () => [], agents: async () => [{ pid: 21, session: "s2" }],
    sessionAt: () => null, tell: (u: Unit, text) => void r.told.push([u.session, text]),
    stopJob: async () => {}, signal: (pid, signal) => void r.signals.push([pid, signal]), self: 10,
    savePaused: async (pids) => void saved.push(pids),
  });
  const shell = (pid: number, gib: number, program: string) => [p(pid, 21, pid, 0.1, "zsh"), p(pid + 1, pid, pid, gib, program)];
  r.state.table = [p(21, 20, 20, 0.5, "claude"), ...shell(30, 6, "lean")];
  await watch.look();
  r.state.table.push(...shell(40, 5, "lean"), ...shell(50, 4, "cargo"), p(60, 21, 60, 1.5, "mcp-browser"));
  r.state.pressure = "high";
  await watch.look();
  assert.deepEqual(r.signals, [[40, "SIGSTOP"], [41, "SIGSTOP"], [50, "SIGSTOP"], [51, "SIGSTOP"]], "the earliest (pid 30) runs on");
  assert.deepEqual(saved.at(-1), [40, 41, 50, 51]);
  await watch.look();
  assert.equal(r.signals.length, 4, "paused once");
  // The pressure gone for EASED_LOOKS looks in a row: one a look, earliest first.
  r.state.pressure = "normal";
  await watch.look();
  assert.equal(r.signals.length, 4, "one look's ease is not memory to spare");
  await watch.look();
  assert.deepEqual(r.signals.slice(4), [[40, "SIGCONT"], [41, "SIGCONT"]]);
  assert.match(r.told.at(-1)![1], /command lean \(pid 40\), paused while .* goes on now/);
  await watch.look();
  assert.deepEqual(r.signals.slice(6), [[50, "SIGCONT"], [51, "SIGCONT"]]);
  assert.deepEqual(saved.at(-1), []);
  // Paused again, then the station ends: nothing is left stopped behind it.
  r.state.pressure = "high";
  await watch.look();
  r.signals.length = 0;
  await watch.close();
  assert.deepEqual(r.signals, [[40, "SIGCONT"], [41, "SIGCONT"], [50, "SIGCONT"], [51, "SIGCONT"]]);
  assert.deepEqual(saved.at(-1), []);
});

for (const later of ["critical", "high"] as const) test(`every big command paused and the memory still ${later}: none goes on; ${later === "critical" ? "the largest is stopped at once" : "after SETTLE_MS the largest is stopped"}`, async () => {
  const r = rig();
  const watch = new MemoryWatch({
    clock: r.clock,
    pressure: async () => r.state.pressure, table: async () => r.state.table, totalBytes: () => 64 * GiB,
    cwds: async () => new Map(), jobs: () => [], agents: async () => [{ pid: 21, session: "s2" }],
    sessionAt: () => null, tell: (u: Unit, text) => void r.told.push([u.session, text]),
    stopJob: async () => {}, signal: (pid, signal) => void r.signals.push([pid, signal]), self: 10,
  });
  const shell = (pid: number, gib: number, program: string) => [p(pid, 21, pid, 0.1, "zsh"), p(pid + 1, pid, pid, gib, program)];
  r.state.table = [p(21, 20, 20, 0.5, "claude"), ...shell(30, 3, "python"), ...shell(40, 7, "python3")];
  r.state.pressure = "high";
  await watch.look();
  assert.deepEqual(r.signals, [[40, "SIGSTOP"], [41, "SIGSTOP"]], "the later one waits");
  // The earlier one ends; the later one, paused, holds its memory and the pressure stays.
  r.state.table = [p(21, 20, 20, 0.5, "claude"), ...shell(40, 7, "python3")];
  r.state.pressure = later;
  r.signals.length = 0;
  if (later === "high") {
    await watch.look();
    assert.deepEqual(r.signals, [], "not at once: the pressure may yet ease");
    // One look's ease, then high again: neither lets it go on nor starts the wait over.
    r.state.pressure = "normal";
    await watch.look();
    r.state.pressure = "high";
    await watch.look();
    assert.deepEqual(r.signals, []);
    await Effect.runPromise(r.clock.adjust(`${SETTLE_MS} millis`));
  }
  const look = watch.look();
  await new Promise((resolve) => setTimeout(resolve, 1));
  await stopping(r, look);
  // (a paused one is let go on only to hear its SIGTERM)
  assert.deepEqual(r.signals, [[40, "SIGTERM"], [41, "SIGTERM"], [40, "SIGCONT"], [41, "SIGCONT"], [40, "SIGKILL"], [41, "SIGKILL"]]);
  assert.ok(!r.told.some(([, text]) => /goes on now/.test(text)), "never told it goes on");
  if (later === "high") assert.ok(r.told.some(([who, text]) => who === "s2" && /every large command .* paused, so it stopped your command python3 \(pid 40\)/.test(text)));
  await watch.close();
});

test("what a command left running after its shell ended stays its session's, and under pressure it is stopped first", async () => {
  const r = rig();
  const watch = new MemoryWatch({
    clock: r.clock,
    pressure: async () => r.state.pressure, table: async () => r.state.table, totalBytes: () => 64 * GiB,
    cwds: async () => new Map(), jobs: () => [], agents: async () => [{ pid: 21, session: "s2" }],
    sessionAt: () => null, tell: (u: Unit, text) => void r.told.push([u.session, text]),
    stopJob: async () => {}, signal: (pid, signal) => void r.signals.push([pid, signal]), self: 10,
  });
  // lake runs lean under the agent's shell; the shell and lake end, lean is left to the system (its parent 1).
  r.state.table = [p(21, 20, 20, 0.5, "claude"), p(30, 21, 30, 0.1, "zsh"), p(31, 30, 30, 0.1, "lake"), p(32, 31, 30, 9, "lean")];
  await watch.look();
  r.state.table = [p(21, 20, 20, 0.5, "claude"), p(32, 1, 30, 9, "lean"), p(33, 32, 30, 1, "lean"), p(60, 1, 60, 8, "Xcode")];
  await watch.look();
  assert.deepEqual(r.signals, [], "nothing stopped while there is room");
  // A pid taken again by another program is not it.
  const units = unitsOf(r.state.table, [], [{ pid: 21, session: "s2" }], 10, new Map([[32, { session: "s2", command: "lean", label: "x" }], [60, { session: "s2", command: "lean", label: "x" }]]));
  assert.deepEqual(units.map((u) => [u.key, u.session, u.pids.sort((a, b) => a - b), u.orphan]), [["orphan:32", "s2", [32, 33], true]]);
  r.state.pressure = "high";
  const look = watch.look();
  await new Promise((resolve) => setTimeout(resolve, 1));
  await stopping(r, look);
  assert.deepEqual(r.signals, [[32, "SIGTERM"], [33, "SIGTERM"], [32, "SIGKILL"], [33, "SIGKILL"]]);
  assert.ok(r.told.some(([who, text]) => who === "s2" && /stopped your command lean \(pid 32, left running after its shell ended\)/.test(text)));
  await watch.close();
});

test("commands in the same directory share its owner lookup within one memory check", async () => {
  const told: string[] = [];
  let reads = 0;
  const watch = new MemoryWatch({
    pressure: async () => "normal",
    table: async () => [p(51, 50, 50, 0, "codex"), p(52, 51, 52, 3, "one"), p(53, 51, 53, 3, "two")],
    totalBytes: () => 8 * GiB,
    cwds: async (pids) => new Map(pids.map((pid) => [pid, "/session/workspace/sub"])),
    jobs: () => [], agents: async () => [{ pid: 51, session: null }],
    sessionAt: () => { reads++; return "s1"; },
    tell: (unit) => { if (unit.session !== null) told.push(unit.session); },
    stopJob: async () => {}, signal: () => {}, self: 10,
  });
  try {
    await watch.look();
    assert.deepEqual(told, ["s1", "s1"]);
    assert.equal(reads, 1);
  } finally { await watch.close(); }
});

test("a command needs no directory lookup until its agent needs a notice", async () => {
  const state = { pressure: "normal" as Pressure, bytes: 1 * GiB, cwds: 0, owners: 0 };
  const told: string[] = [];
  const watch = new MemoryWatch({
    pressure: async () => state.pressure,
    table: async () => [p(51, 50, 50, 0, "codex"), { ...p(52, 51, 52, 0, "build"), bytes: state.bytes }],
    totalBytes: () => 8 * GiB,
    cwds: async (pids) => { state.cwds++; return new Map(pids.map((pid) => [pid, "/session/workspace"])); },
    jobs: () => [], agents: async () => [{ pid: 51, session: null }],
    sessionAt: () => { state.owners++; return "s1"; },
    tell: (unit) => { if (unit.session !== null) told.push(unit.session); },
    stopJob: async () => {}, signal: () => {}, self: 10,
  });
  try {
    await watch.look();
    assert.deepEqual([state.cwds, state.owners], [0, 0]);
    state.pressure = "high";
    await watch.look();
    assert.deepEqual(told, ["s1"]);
    assert.deepEqual([state.cwds, state.owners], [1, 1]);
    await watch.look();
    assert.deepEqual([state.cwds, state.owners], [1, 1], "already told at this pressure");
    state.bytes = 3 * GiB;
    await watch.look();
    assert.deepEqual(told, ["s1", "s1"]);
    assert.deepEqual([state.cwds, state.owners], [2, 2]);
  } finally { await watch.close(); }
});

async function stopping(r: Rig, look: Promise<unknown>) {
  // A command's stop waits STOP_GRACE_MS before the SIGKILL.
  for (let i = 0; i < 10 && r.signals.length > 0 && !r.signals.some(([, s]) => s === "SIGKILL"); i++) {
    await Effect.runPromise(r.clock.adjust(`${STOP_GRACE_MS} millis`));
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await look;
}

test("a shared command already told under pressure is named again when it must be stopped", async () => {
  const r = rig();
  r.state.table = tables.some(9);
  r.state.pressure = "critical";
  const first = r.watch.look();
  await new Promise((resolve) => setTimeout(resolve, 1));
  await stopping(r, first);
  assert.ok(r.told.some(([who, text]) => who === "s9" && /memory is under pressure/.test(text)));

  // The shared command remains while the first stop settles. It needs no owner read until the next stop.
  r.state.table = [p(51, 50, 50, 0.4, "codex"), p(52, 51, 52, 1, "pnpm")];
  r.signals.length = 0;
  const reads = [r.state.cwds, r.state.owners];
  await r.watch.look();
  assert.deepEqual([r.state.cwds, r.state.owners], reads);
  await Effect.runPromise(r.clock.adjust(`${SETTLE_MS} millis`));
  const second = r.watch.look();
  await new Promise((resolve) => setTimeout(resolve, 1));
  await stopping(r, second);
  assert.deepEqual([r.state.cwds, r.state.owners], reads.map((n) => n + 1));
  assert.deepEqual(r.signals, [[52, "SIGTERM"], [52, "SIGKILL"]]);
  assert.ok(r.told.some(([who, text]) => who === "s9" && /stopped your command pnpm/.test(text)));
});

test("about to run out, the largest is stopped and its agent told why; the next only after a while, if still so", async () => {
  const r = rig();
  r.state.table = tables.some(9);
  r.state.pressure = "critical";
  const first = r.watch.look();
  await new Promise((resolve) => setTimeout(resolve, 1));
  await stopping(r, first);
  assert.deepEqual(r.signals, [[22, "SIGTERM"], [23, "SIGTERM"], [22, "SIGKILL"], [23, "SIGKILL"]]);
  assert.ok(r.told.some(([who, text]) => who === "s2" && /about to run out of memory, so it stopped your command zig/.test(text)));
  // Still critical, the big command gone: the job is next, but not before SETTLE_MS.
  r.state.table = tables.some(0).filter((x) => x.pid !== 22 && x.pid !== 23);
  await r.watch.look();
  assert.deepEqual(r.stoppedJobs, []);
  await Effect.runPromise(r.clock.adjust(`${SETTLE_MS} millis`));
  await r.watch.look();
  assert.deepEqual(r.stoppedJobs, ["job_1"]);
  assert.ok(r.told.some(([who, text]) => who === "job_1" && /stopped your Job "build"/.test(text)));
});

test("a watch started looks at once, not a round later: a station started again after a freeze stops what still eats the memory", async () => {
  const r = rig();
  r.state.table = tables.some(9);
  r.state.pressure = "critical";
  r.watch.start();
  try {
    await Effect.runPromise(r.clock.adjust("0 millis"));
    // In-process promises only (the rig's table, pressure, signals): let them run, never waiting on time.
    for (let i = 0; i < 100 && r.signals.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(r.state.exact, [true], "one look, the memory read exactly");
    assert.deepEqual(r.signals.slice(0, 2), [[22, "SIGTERM"], [23, "SIGTERM"]]);
  } finally {
    await r.watch.close();
  }
});

test("a look asked for while one runs is that one: nothing is told or stopped twice", async () => {
  const r = rig();
  r.state.table = tables.some(9);
  r.state.pressure = "high";
  const first = r.watch.look();
  const second = r.watch.look();
  assert.equal(first, second);
  assert.equal(await first, "high");
  assert.equal(await second, "high");
  assert.deepEqual(r.state.exact, [true]);
  const told = r.told.length;
  assert.ok(told > 0);
  // Once it is done, the next look is a look of its own.
  await r.watch.look();
  assert.deepEqual(r.state.exact, [true, true]);
  assert.equal(r.told.length, told, "told once while the pressure lasts");
});

test("what a station before this one paused goes on before the first look pauses anything, and this one's record stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paused-"));
  try {
    const file = join(dir, "paused-commands.json");
    await writeFile(file, JSON.stringify([777, 1, "x"]));
    const events: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const shell = (pid: number, gib: number) => [p(pid, 21, pid, 0.1, "zsh"), p(pid + 1, pid, pid, gib, "lean")];
    const watch: MemoryWatch = new MemoryWatch({
      pressure: async () => "high", table: async () => [p(21, 20, 20, 0.5, "claude"), ...shell(30, 6), ...shell(40, 5)], totalBytes: () => 64 * GiB,
      cwds: async () => new Map(), jobs: () => [], agents: async () => [{ pid: 21, session: "s2" }],
      sessionAt: () => null, tell: () => {}, stopJob: async () => {}, self: 10,
      signal: (pid, signal) => void events.push(`${signal} ${pid}`),
      savePaused: async (pids) => {
        events.push(`save ${pids.join(",")}`);
        await writeFile(file, JSON.stringify(pids));
      },
      beforeFirstLook: async () => {
        await gate;
        await resumePausedBefore(file, (pids) => watch.resumeSaved(pids));
        events.push("resumed");
      },
    });
    const look = watch.look();
    await flush();
    assert.equal(events.length, 0, "the first look waits for what was paused before");
    release();
    await look;
    assert.equal(events[0], "SIGCONT 777");
    assert.equal(events[1], "resumed");
    assert.ok(events.slice(2).some((e) => e.startsWith("SIGSTOP")), "then this station pauses its own");
    assert.ok(!events.slice(2).includes("SIGCONT 777"));
    const kept = JSON.parse(await readFile(file, "utf8")) as number[];
    assert.ok(kept.length > 0, "this station's record of what it paused is kept");
    // Only before the first look.
    await watch.look();
    assert.equal(events.filter((e) => e === "resumed").length, 1);
    await watch.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failure before the first look is only logged: the look goes on", async () => {
  const r = rig();
  const watch = new MemoryWatch({
    pressure: async () => "normal", table: async (exact) => (r.state.exact.push(exact), []), totalBytes: () => 64 * GiB,
    cwds: async () => new Map(), jobs: () => [], agents: async () => [], sessionAt: () => null, tell: () => {},
    stopJob: async () => {}, signal: () => {}, self: 10,
    beforeFirstLook: async () => {
      throw new Error("unreadable");
    },
  });
  assert.equal(await watch.look(), "normal");
  assert.deepEqual(r.state.exact, [false]);
});

test("the kernel's log says whom its OOM killer killed, and when", () => {
  assert.deepEqual(kmsgKill("3,8812,52194958134,-;Out of memory: Killed process 1190811 (chromium) total-vm:1518404136kB, anon-rss:122600kB, file-rss:128316kB, shmem-rss:4148kB, UID:1000 pgtables:2173kB oom_score_adj:300"),
    { usec: 52194958134, pid: 1190811, name: "chromium" });
  assert.deepEqual(kmsgKill("3,9001,77000000,-;Memory cgroup out of memory: Killed process 42 (cargo build) total-vm:10kB"), { usec: 77000000, pid: 42, name: "cargo build" });
  assert.equal(kmsgKill("6,8813,52194958200,-;oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,task=chromium,pid=1190811,uid=1000"), null);
  assert.equal(kmsgKill("6,1,1,-;Linux version 6.12"), null);
});

test("a process the kernel kills for memory is told to the agent whose unit it was at the last look; one of nobody's only logged", async () => {
  const told: [string | null, string][] = [];
  let hear: ((kill: { pid: number; name: string }) => void) | null = null;
  const watch = new MemoryWatch({
    pressure: async () => "normal",
    // A runner's claude (21) running a shell (22) and the browser it started (23); a job (30, 31).
    table: async () => [p(20, 1, 20, 0, "stillfail-runner"), p(21, 20, 20, 0.5, "claude"), p(22, 21, 22, 0.1, "/bin/sh"), p(23, 22, 22, 0.4, "/usr/lib/chromium/chromium"),
      p(30, 1, 30, 0.1, "sh"), p(31, 30, 30, 0.2, "cargo")],
    totalBytes: () => 16 * GiB, freeBytes: () => 2 * GiB,
    cwds: async () => new Map(), sessionAt: () => null,
    jobs: () => [{ id: "job_1", session: "s1", pgid: 30, label: 'Job "build" (job_1)' }], agents: async () => [{ pid: 21, session: "s2" }],
    tell: (unit, text) => told.push([unit.session, text]),
    stopJob: async () => {}, signal: () => {}, self: 10,
    kills: (heard) => { hear = heard; return () => { hear = null; }; },
  });
  watch.start();
  try {
    await watch.look();
    await watch.killed({ pid: 23, name: "chromium" });
    await watch.killed({ pid: 31, name: "cargo" });
    await watch.killed({ pid: 999, name: "Xorg" });
    assert.equal(told.length, 2);
    assert.equal(told[0]![0], "s2");
    assert.match(told[0]![1], /the kernel killed chromium \(pid 23\), a process of your command chromium \(pid 22\)\. The machine had 2\.0 GiB free of 16\.0 GiB just after\./);
    assert.equal(told[1]![0], "s1");
    assert.match(told[1]![1], /killed cargo \(pid 31\), a process of your Job "build" \(job_1\)/);
    assert.notEqual(hear, null, "heard while it runs");
  } finally {
    await watch.close();
  }
  assert.equal(hear, null, "no longer heard once closed");
});

test("a kill heard just after a look that no longer saw its process is still its agent's; a shared runtime's command is found by a process of it still alive", async () => {
  const told: [string | null, string][] = [];
  let table = [p(50, 1, 50, 0, "stillfail-runner"), p(51, 50, 50, 0.5, "codex"), p(52, 51, 52, 0.1, "/bin/sh"), p(53, 52, 52, 0.4, "node")];
  const asked: number[][] = [];
  const watch = new MemoryWatch({
    pressure: async () => "normal",
    table: async () => table,
    totalBytes: () => 16 * GiB,
    cwds: async (pids) => { asked.push(pids); return new Map(pids.filter((pid) => table.some((x) => x.pid === pid)).map((pid) => [pid, "/w/s3"])); },
    sessionAt: (dir) => (dir === "/w/s3" ? "s3" : null),
    jobs: () => [], agents: async () => [{ pid: 51, session: null }],
    tell: (unit, text) => told.push([unit.session, text]),
    stopJob: async () => {}, signal: () => {}, self: 10,
  });
  try {
    await watch.look();
    // The shell (52), the command's first process, is killed; the look after it no longer sees it.
    table = table.filter((x) => x.pid !== 52);
    await watch.look();
    await watch.killed({ pid: 52, name: "sh" });
    assert.equal(told.length, 1);
    assert.equal(told[0]![0], "s3");
    assert.match(told[0]![1], /killed sh \(pid 52\)/);
    assert.deepEqual(asked.at(-1), [53], "its directory asked of the process still alive");
  } finally {
    await watch.close();
  }
});

test("each look puts what the agents run first for the kernel's OOM killer: their jobs' and commands' processes, never a runtime or the station", async () => {
  const first: number[][] = [];
  const watch = new MemoryWatch({
    pressure: async () => "normal",
    table: async () => [p(10, 1, 10, 0.5, "node"), p(20, 1, 20, 0, "stillfail-runner"), p(21, 20, 20, 0.5, "claude"), p(22, 21, 22, 0.1, "/bin/sh"), p(23, 22, 22, 2, "cargo"),
      p(30, 1, 30, 0.1, "sh"), p(31, 30, 30, 0.2, "server")],
    totalBytes: () => 16 * GiB, cwds: async () => new Map(), sessionAt: () => null,
    jobs: () => [{ id: "job_1", session: "s1", pgid: 30, label: "job" }], agents: async () => [{ pid: 21, session: "s2" }],
    tell: () => {}, stopJob: async () => {}, signal: () => {}, self: 10,
    killFirst: (pids) => first.push([...pids].sort((a, b) => a - b)),
  });
  try {
    await watch.look();
    assert.deepEqual(first, [[22, 23, 30, 31]]);
  } finally {
    await watch.close();
  }
});

test("process detached before the first poll is discovered via session workspace cwd, gets OOM_FIRST, caches non-orphans, and stops under high pressure", async () => {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let pressure: Pressure = "normal";
  const table: ProcessInfo[] = [
    p(1, 0, 1, 0, "systemd"),
    p(5, 1, 5, 0.05, "stillfail-station"),
    p(10, 5, 10, 0.5, "node"),
    // Station helper child whose cwd happens to be inside a session workspace: must stay protected.
    p(11, 10, 10, 0.9, "stillfail-pion"),
    p(20, 1, 20, 0.01, "stillfail-runner"),
    p(21, 20, 20, 0.8, "claude"),
    // Unrelated host app over TOLD_MIN outside orphanRoots.
    p(60, 1, 60, 4, "Xcode"),
    // Detached batch driver reparented to systemd --user (pid 1000) before MemoryWatch ever saw it under pid 21.
    p(1000, 1, 1000, 0.02, "systemd"),
    p(5000, 1000, 5000, 0.05, "python3"),
    p(5001, 5000, 5000, 0.85, "rodcell3d.py"),
    p(5002, 5000, 5000, 0.85, "rodcell3d.py"),
  ];
  const cwdMap = new Map<number, string>([
    [11, "/data/station/sessions/chat/c-1/workspace"],
    [20, "/data/station/sessions/chat/c-1/workspace"],
    [21, "/data/station/sessions/chat/c-1/workspace"],
    [60, "/Users/dev/app"],
    [1000, "/home/monoid"],
    [5000, "/data/station/sessions/chat/c-1/workspace"],
    [5001, "/data/station/sessions/chat/c-1/workspace"],
    [5002, "/data/station/sessions/chat/c-1/workspace"],
  ]);
  const cwdCalls: number[][] = [];
  const first: number[][] = [];
  const told: [string | null, string][] = [];
  const signals: [number, string][] = [];
  const watch = new MemoryWatch({
    clock,
    pressure: async () => pressure,
    table: async () => table,
    totalBytes: () => 22 * GiB,
    cwds: async (pids) => {
      cwdCalls.push([...pids]);
      return new Map(pids.flatMap((pid) => (cwdMap.has(pid) ? [[pid, cwdMap.get(pid)!] as const] : [])));
    },
    jobs: () => [],
    agents: async () => [{ pid: 21, runner: 20, session: "c-1" }],
    sessionAt: (dir) => (dir.startsWith("/data/station/sessions/chat/c-1/") || dir === "/data/station/sessions/chat/c-1/workspace" ? "c-1" : null),
    tell: (u, text) => void told.push([u.session, text]),
    stopJob: async () => {},
    signal: (pid, sig) => void signals.push([pid, sig]),
    self: 10,
    orphanRoots: ["/data/station/sessions", "/data/station/remote"],
    killFirst: (pids) => first.push([...pids].sort((a, b) => a - b)),
  });
  try {
    await watch.look();
    assert.deepEqual(first[0], [5000, 5001, 5002], "detached orphan subtree gets OOM_FIRST; station/runner/runtime/Xcode excluded");
    assert.equal(cwdCalls.length, 1);
    assert.ok(!cwdCalls[0]!.includes(11), "station child never scanned");
    assert.ok(!cwdCalls[0]!.includes(20) && !cwdCalls[0]!.includes(21), "runner and runtime never scanned");

    // Look #2 with a new worker child (5003): already remembered as orphan:5000, and Xcode/systemd --user cached as non-orphan -> 0 cwds calls.
    table.push(p(5003, 5000, 5000, 0.85, "rodcell3d.py"));
    await watch.look();
    assert.equal(cwdCalls.length, 1, "no redundant cwds scan for cached non-orphans or already-remembered orphans");
    assert.deepEqual(first[1], [5000, 5001, 5002, 5003]);
    assert.equal(signals.length, 0, "nothing stopped while memory is normal");

    // High pressure stops the detached orphan subtree immediately and notifies its session.
    pressure = "high";
    const look = watch.look();
    await new Promise((resolve) => setTimeout(resolve, 1));
    await Effect.runPromise(clock.adjust(`${STOP_GRACE_MS} millis`));
    await look;
    assert.deepEqual(
      signals.filter(([, s]) => s === "SIGTERM").map(([pid]) => pid).sort((a, b) => a - b),
      [5000, 5001, 5002, 5003],
    );
    assert.deepEqual(
      signals.filter(([, s]) => s === "SIGKILL").map(([pid]) => pid).sort((a, b) => a - b),
      [5000, 5001, 5002, 5003],
    );
    assert.ok(signals.slice(0, 4).every(([, s]) => s === "SIGTERM") && signals.slice(4).every(([, s]) => s === "SIGKILL"));
    assert.ok(told.some(([who, text]) => who === "c-1" && /stopped your command rodcell3d\.py \(pid 5000, left running after its shell ended\)/.test(text)));
  } finally {
    await watch.close();
  }
});

test("detached orphan surviving a station restart (empty #remembered) is discovered on first look and stopped before running jobs under critical pressure", async () => {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const table: ProcessInfo[] = [
    p(1, 0, 1, 0, "systemd"),
    p(10, 1, 10, 0.5, "node"),
    // Larger active job (4 GiB) vs surviving detached orphan (1.5 GiB) left behind from before restart.
    p(30, 1, 30, 4, "cargo"),
    p(800, 1, 800, 1.5, "python3"),
    // Prefix-collision path `/data/station/sessions-other` must NOT match `/data/station/sessions`.
    p(900, 1, 900, 3, "other"),
  ];
  const stoppedJobs: string[] = [];
  const signals: [number, string][] = [];
  const told: [string | null, string][] = [];
  const cwdMap = new Map<number, string>([
    [800, "/data/station/sessions/chat/c-2/workspace/sub"],
    [900, "/data/station/sessions-other/chat/x"],
  ]);
  const watch = new MemoryWatch({
    clock,
    pressure: async () => "critical",
    table: async () => table,
    totalBytes: () => 16 * GiB,
    cwds: async (pids) => new Map(pids.flatMap((pid) => (cwdMap.has(pid) ? [[pid, cwdMap.get(pid)!] as const] : []))),
    jobs: () => [{ id: "job_1", session: "c-job", pgid: 30, label: 'Job "build" (job_1)' }],
    agents: async () => [],
    sessionAt: (dir) => (dir.startsWith("/data/station/sessions/chat/c-2/") ? "c-2" : null),
    tell: (u, text) => void told.push([u.job ?? u.session, text]),
    stopJob: async (id) => void stoppedJobs.push(id),
    signal: (pid, sig) => void signals.push([pid, sig]),
    self: 10,
    orphanRoots: async () => ["/data/station/sessions", "/"],
  });
  try {
    const look = watch.look();
    await new Promise((resolve) => setTimeout(resolve, 1));
    await Effect.runPromise(clock.adjust(`${STOP_GRACE_MS} millis`));
    await look;
    assert.deepEqual(stoppedJobs, [], "surviving detached orphan is stopped before active jobs");
    assert.deepEqual(signals, [[800, "SIGTERM"], [800, "SIGKILL"]]);
    assert.ok(told.some(([who, text]) => who === "c-2" && /command python3 \(pid 800, left running after its shell ended\)/.test(text)));
  } finally {
    await watch.close();
  }
});

test("detachedOrphanCandidates and detachedOrphanUnits ignore root '/' and protect station/runner/runtime subtrees", () => {
  const table = [
    p(1, 0, 1, 0, "systemd"),
    p(5, 1, 5, 0.05, "stillfail-station"),
    p(10, 5, 10, 0.5, "node"),
    p(11, 10, 10, 1.0, "stillfail-pion"),
    p(20, 10, 20, 0.01, "stillfail-runner"),
    p(21, 20, 20, 1.0, "agy"),
    p(700, 1, 700, 1.0, "stray"),
  ];
  const { candidates, protectedPids } = detachedOrphanCandidates(table, [{ pid: 21, runner: 20, session: "s1" }], 10, new Set());
  assert.deepEqual(candidates, [700]);
  assert.ok(protectedPids.has(5) && protectedPids.has(10) && protectedPids.has(11) && protectedPids.has(20) && protectedPids.has(21));
  const none = detachedOrphanUnits(table, protectedPids, new Map([[700, "/tmp/work"]]), ["/"], () => "s1");
  assert.deepEqual(none, [], "filesystem root '/' is never accepted as an orphan root");
});

test("Linux cgroup v2 parsers handle valid paths, root cgroup, traversal, anon bytes, and pids", () => {
  assert.equal(cgroupV2Path("0::/app.slice/stillfail-station.service\n"), "/app.slice/stillfail-station.service");
  assert.equal(cgroupV2Path("12:memory:/legacy\n0::/user.slice/s.service\n"), "/user.slice/s.service");
  assert.equal(cgroupV2Path("0::/\n"), null);
  assert.equal(cgroupV2Path("0::/app.slice/../etc\n"), null);
  assert.equal(cgroupV2Path("12:memory:/legacy\n"), null);
  assert.equal(parseCgroupAnon("file 4000\nanon 6979321856\nslab 123\n"), 6979321856);
  assert.equal(parseCgroupAnon("file 4000\nanon_thp 1024\n"), null);
  assert.deepEqual([...parseCgroupPids("10\n21\nbad\n0\n5000\n")], [10, 21, 5000]);
});

test("pressure logs include Linux cgroup anon unattributed gap and re-log on high -> critical escalation (re-checking chdir'd processes)", async () => {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  let pressure: Pressure = "normal";
  let anonGiB = 6.5;
  let strayCwd = "/tmp/unrelated";
  const table: ProcessInfo[] = [
    p(10, 1, 10, 0.5, "node"),
    p(21, 20, 20, 1.75, "claude"),
    p(30, 1, 30, 0.75, "sh"),
    p(400, 1, 400, 2.5, "python3"),
    // Process outside the station cgroup must not appear in largestUnattributed.
    p(999, 1, 999, 9.0, "outside"),
  ];
  const signals: [number, string][] = [];
  const lines: Line[] = [];
  hearLines((line) => lines.push(line));
  const watch = new MemoryWatch({
    clock,
    pressure: async () => pressure,
    table: async () => table,
    totalBytes: () => 22 * GiB,
    cwds: async (pids) => new Map(pids.flatMap((pid) => (pid === 400 ? [[400, strayCwd] as const] : []))),
    jobs: () => [{ id: "job_1", session: "s1", pgid: 30, label: 'Job "audit" (job_1)' }],
    agents: async () => [{ pid: 21, runner: 20, session: "s2" }],
    sessionAt: (dir) => (dir.startsWith("/data/station/sessions/chat/c-3/") || dir === "/data/station/sessions/chat/c-3/workspace" ? "c-3" : null),
    tell: () => {},
    stopJob: async () => {},
    signal: (pid, sig) => void signals.push([pid, sig]),
    self: 10,
    orphanRoots: ["/data/station/sessions"],
    cgroup: async () => ({ anonBytes: anonGiB * GiB, pids: new Set([10, 21, 30, 400]) }),
  });
  try {
    // Warm up non-orphan cache for pid 400 while normal.
    await watch.look();
    // normal -> high: logs snapshot with cgroup anon gap & largest unattributed processes inside cgroup.
    pressure = "high";
    await watch.look();
    await watch.look(); // repeated high: must not spam
    const pressedLogs = () => lines.filter((l) => l.message === "the memory is under pressure");
    assert.equal(pressedLogs().length, 1);
    const firstLog = pressedLogs()[0]!.fields;
    assert.equal(firstLog.pressure, "high");
    assert.equal(firstLog.cgroupAnonBytes, 6.5 * GiB);
    assert.equal(firstLog.unitsBytes, 0.75 * GiB);
    assert.equal(firstLog.unattributedBytes, 4.75 * GiB);
    assert.deepEqual(firstLog.largestUnattributed, [
      ["python3 (pid 400)", 2.5 * GiB],
      ["claude (pid 21)", 1.75 * GiB],
      ["node (pid 10)", 0.5 * GiB],
    ]);

    // Escalate high -> critical: re-logs snapshot AND clears #nonOrphan so chdir'd pid 400 is discovered as orphan:400.
    strayCwd = "/data/station/sessions/chat/c-3/workspace";
    anonGiB = 8.0;
    pressure = "critical";
    const critLook = watch.look();
    await new Promise((resolve) => setTimeout(resolve, 1));
    await Effect.runPromise(clock.adjust(`${STOP_GRACE_MS} millis`));
    await critLook;
    assert.equal(pressedLogs().length, 2, "high -> critical escalation re-logs pressure snapshot");
    const critLog = pressedLogs()[1]!.fields;
    assert.equal(critLog.pressure, "critical");
    assert.equal(critLog.cgroupAnonBytes, 8.0 * GiB);
    assert.equal(critLog.unitsBytes, 3.25 * GiB);
    assert.equal(critLog.unattributedBytes, 2.25 * GiB);
    assert.deepEqual(critLog.largestUnattributed, [
      ["claude (pid 21)", 1.75 * GiB],
      ["node (pid 10)", 0.5 * GiB],
    ]);
    assert.deepEqual(signals, [[400, "SIGTERM"], [400, "SIGKILL"]]);

    // Pid 400 exited after SIGKILL; repeated critical -> critical must not spam again.
    table.splice(table.findIndex((x) => x.pid === 400), 1);
    await watch.look();
    assert.equal(pressedLogs().length, 2);

    // Dropping back to normal resets so the next high logs fresh.
    pressure = "normal";
    await watch.look();
    pressure = "high";
    await watch.look();
    assert.equal(pressedLogs().length, 3);
  } finally {
    hearLines(null);
    await watch.close();
  }
});

test("candidates whose cwd cannot be read (e.g. root WindowServer on macOS) are cached as non-orphans until pressure escalates; transient cwds failure is not cached", async () => {
  let pressure: Pressure = "normal";
  let failCwds = true;
  const table: ProcessInfo[] = [
    p(1, 0, 1, 0, "launchd"),
    p(10, 1, 10, 0.5, "node"),
    // Root-owned WindowServer: `lsof -d cwd` omits it from the returned map.
    p(200, 1, 200, 1.25, "WindowServer"),
    // User process whose cwd IS readable and outside orphanRoots.
    p(300, 1, 300, 1.0, "Safari"),
  ];
  const cwdCalls: number[][] = [];
  const watch = new MemoryWatch({
    pressure: async () => pressure,
    table: async () => table,
    totalBytes: () => 32 * GiB,
    cwds: async (pids) => {
      cwdCalls.push([...pids].sort((a, b) => a - b));
      if (failCwds) throw new Error("lsof transient error");
      // Return only Safari (300); omit WindowServer (200).
      return new Map(pids.includes(300) ? [[300, "/Users/dev"]] : []);
    },
    jobs: () => [],
    agents: async () => [],
    sessionAt: () => null,
    tell: () => {},
    stopJob: async () => {},
    signal: () => {},
    self: 10,
    orphanRoots: ["/data/station/sessions"],
  });
  try {
    // Look #1: cwds throws -> must not poison #nonOrphan.
    await watch.look();
    assert.deepEqual(cwdCalls, [[200, 300]]);

    // Look #2: cwds succeeds returning only [300]; both 200 (unreadable) and 300 (outside roots) are cached.
    failCwds = false;
    await watch.look();
    assert.deepEqual(cwdCalls, [[200, 300], [200, 300]]);

    // Look #3: neither 200 nor 300 should be re-queried on idle looks.
    await watch.look();
    assert.equal(cwdCalls.length, 2, "unreadable root pids are not re-queried every idle look");

    // Pressure escalation clears #nonOrphan so candidates are re-checked once.
    pressure = "high";
    await watch.look();
    assert.deepEqual(cwdCalls, [[200, 300], [200, 300], [200, 300]]);
  } finally {
    await watch.close();
  }
});

test("MemoryWatch holds the task queue at high while paused commands remain and releases normal once all resume", async () => {
  let pressure: Pressure | null = "high";
  const seen: (Pressure | null)[] = [];
  const signals: [number, NodeJS.Signals][] = [];
  const table: ProcessInfo[] = [
    p(1, 0, 1, 0, "init"),
    p(10, 1, 10, 0.2, "node"),
    p(20, 10, 20, 0.1, "claude"),
    // Two big commands >= PAUSED_MIN (2 GiB) so the second is paused under high pressure.
    p(30, 20, 30, 3.0, "cargo"),
    p(40, 20, 40, 3.0, "rustc"),
  ];
  const watch = new MemoryWatch({
    pressure: async () => pressure,
    onPressure: (p) => seen.push(p),
    table: async () => table,
    totalBytes: () => 21 * GiB,
    cwds: async () => new Map(),
    jobs: () => [],
    agents: async () => [{ pid: 20, session: "chat:a" }],
    sessionAt: () => "chat:a",
    tell: () => {},
    stopJob: async () => {},
    signal: (pid, sig) => signals.push([pid, sig]),
    self: 10,
  });
  try {
    // High pressure pauses the second big command (pid 40).
    await watch.look();
    assert.equal(watch.holdingQueue(), true);
    assert.deepEqual(seen, ["high"]);
    assert.ok(signals.some(([pid, sig]) => pid === 40 && sig === "SIGSTOP"));

    // First normal look: EASED_LOOKS not yet met, pid 40 stays paused, so queue still sees "high".
    pressure = "normal";
    await watch.look();
    assert.equal(watch.holdingQueue(), true);
    assert.deepEqual(seen, ["high", "high"]);

    // Second normal look: EASED_LOOKS met, pid 40 resumes (SIGCONT), #paused becomes empty -> queue sees "normal".
    await watch.look();
    assert.equal(watch.holdingQueue(), false);
    assert.deepEqual(seen, ["high", "high", "normal"]);
    assert.ok(signals.some(([pid, sig]) => pid === 40 && sig === "SIGCONT"));
  } finally {
    await watch.close();
  }
});

test("MemoryWatch still reports effective pressure via onPressure when a non-pressed look throws mid-scan", async () => {
  const seen: (Pressure | null)[] = [];
  const watch = new MemoryWatch({
    pressure: async () => "normal",
    onPressure: (p) => seen.push(p),
    table: async () => [p(1, 0, 1, 0, "init"), p(10, 1, 10, 0.2, "node")],
    totalBytes: () => 21 * GiB,
    cwds: async () => new Map(),
    jobs: () => [],
    agents: async () => {
      throw new Error("agents scan failed");
    },
    sessionAt: () => null,
    tell: () => {},
    stopJob: async () => {},
    signal: () => {},
    self: 10,
  });
  try {
    await assert.rejects(() => watch.look(), /agents scan failed/);
    assert.deepEqual(seen, ["normal"]);
  } finally {
    await watch.close();
  }
});
