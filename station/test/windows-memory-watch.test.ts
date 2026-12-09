// The memory watch on Windows (jobs/memory.ts, platform/windows.ts): the process table the runner lists
// (`stillfail-runner --ps`), a job's processes found under its runner as its group, and pausing a command (SIGSTOP,
// SIGCONT) through the runner's `--suspend` and `--resume` (`pause`), as Windows has no such signals: a unit at once,
// one call after another, waited for as the station ends and before its first look. No process is started.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { Pressure } from "../src/jobs/admit.ts";
import { type MemoryOptions, MemoryWatch, PAUSE_PIDS_MOST, STOP_GRACE_MS, resumePausedBefore, runnerPause, unitsOf } from "../src/jobs/memory.ts";
import type { ProcessInfo } from "../src/platform/index.ts";
import { runnerProcessTable } from "../src/platform/windows.ts";

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("the_runner's_table_is_read_each_process_its_own_group", () => {
  const text = JSON.stringify([
    { pid: 4, ppid: 0, bytes: 0, command: "System" },
    { pid: 700, ppid: 600, bytes: 52428800, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, bytes: 42949672960, command: "C:\\Tools\\AssetRipper.exe" },
  ]);
  assert.deepEqual(runnerProcessTable(text), [
    { pid: 4, ppid: 0, pgid: 4, bytes: 0, command: "System" },
    { pid: 700, ppid: 600, pgid: 700, bytes: 52428800, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, pgid: 701, bytes: 42949672960, command: "C:\\Tools\\AssetRipper.exe" },
  ]);
});

test("entries_without_a_pid_parent_or_bytes_are_passed_over", () => {
  const text = JSON.stringify([
    { pid: 0, ppid: 0, bytes: 0, command: "[System Process]" },
    { ppid: 1, bytes: 10, command: "no pid" },
    { pid: 10, bytes: 10, command: "no parent" },
    { pid: 11, ppid: 1, command: "no bytes" },
    { pid: 12, ppid: 1, bytes: -1, command: "negative" },
    { pid: 13, ppid: 1, bytes: 1.5, command: "fraction" },
    { pid: "14", ppid: 1, bytes: 10, command: "a string" },
    null,
    "line",
    { pid: 15, ppid: 1, bytes: 10 },
    { pid: 16, ppid: 1, bytes: 10, command: 7 },
  ]);
  assert.deepEqual(runnerProcessTable(text), [
    { pid: 15, ppid: 1, pgid: 15, bytes: 10, command: "" },
    { pid: 16, ppid: 1, pgid: 16, bytes: 10, command: "" },
  ]);
});

test("what_is_not_an_array_is_no_table", () => {
  for (const text of ["", "not json", "{\"pid\":1}", "null", "[{\"pid\":1,\"ppid\":0,\"bytes\":1,\"command\":\"x\"}"]) {
    assert.equal(runnerProcessTable(text), null, text);
  }
  assert.deepEqual(runnerProcessTable("[]\r\n"), []);
});

test("a_job's_processes_are_found_under_its_runner_and_named_by_their_program", () => {
  const table = runnerProcessTable(JSON.stringify([
    { pid: 500, ppid: 1, bytes: 300 << 20, command: "C:\\Program Files\\still.fail\\node.exe" },
    { pid: 700, ppid: 500, bytes: 2 << 20, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 701, ppid: 700, bytes: 4 << 20, command: "C:\\Program Files\\Git\\usr\\bin\\sh.exe" },
    { pid: 702, ppid: 701, bytes: 40 * 2 ** 30, command: "C:\\Tools\\AssetRipper.exe" },
    { pid: 800, ppid: 500, bytes: 1 << 20, command: "C:\\Program Files\\still.fail\\stillfail-runner.exe" },
    { pid: 801, ppid: 800, bytes: 9 << 20, command: "C:\\Users\\lin\\AppData\\Roaming\\npm\\node_modules\\claude.exe" },
    { pid: 802, ppid: 801, bytes: 6 << 20, command: "C:\\Program Files\\nodejs\\node.exe" },
  ]))!;
  const units = unitsOf(table, [{ id: "j1", session: "s1", pgid: 700, label: "job assets" }], [{ pid: 801, runner: 800, session: "s2" }], 500);
  assert.deepEqual(units.map((u) => ({ key: u.key, session: u.session, pids: [...u.pids].sort(), bytes: u.bytes, label: u.label })), [
    { key: "job:j1", session: "s1", pids: [700, 701, 702], bytes: (2 << 20) + (4 << 20) + 40 * 2 ** 30, label: "job assets" },
    { key: "pid:802", session: "s2", pids: [802], bytes: 6 << 20, label: "command node.exe (pid 802)" },
  ]);
});

// What a MemoryWatch with `pause` (as on Windows) asks of it: one call a unit, the processes as the table says them.
const shell = (pid: number, gib: number, program: string): ProcessInfo[] => [
  { pid, ppid: 21, pgid: pid, bytes: 0.1 * GiB, command: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" },
  { pid: pid + 1, ppid: pid, pgid: pid + 1, bytes: gib * GiB, command: `C:\\Tools\\${program}` },
];
const GiB = 1024 ** 3;
function windowsWatch(o: { pause: (pids: number[], stop: boolean) => Promise<void>; signals?: [number, string][]; table: () => ProcessInfo[] | Promise<ProcessInfo[]>;
  pressure: () => Pressure; clock?: MemoryOptions["clock"]; beforeFirstLook?: () => Promise<void>; savePaused?: (pids: number[]) => Promise<void> }): MemoryWatch {
  return new MemoryWatch({
    ...(o.clock ? { clock: o.clock } : {}),
    pressure: async () => o.pressure(), table: async () => o.table(), totalBytes: () => 64 * GiB,
    cwds: async () => new Map(), jobs: () => [], agents: async () => [{ pid: 21, session: "s2" }],
    sessionAt: () => null, tell: () => {}, stopJob: async () => {}, self: 10,
    signal: (pid, signal) => void o.signals?.push([pid, signal]),
    pause: o.pause,
    ...(o.beforeFirstLook ? { beforeFirstLook: o.beforeFirstLook } : {}),
    ...(o.savePaused ? { savePaused: o.savePaused } : {}),
  });
}

test("a_unit's_processes_pause_and_go_on_in_one_call_and_never_by_a_signal", async () => {
  const calls: [string, number[]][] = [];
  const signals: [number, string][] = [];
  let pressure: Pressure = "normal";
  const table = [{ pid: 21, ppid: 20, pgid: 21, bytes: GiB / 2, command: "claude.exe" }, ...shell(30, 6, "lean.exe")];
  const watch = windowsWatch({ pause: async (pids, stop) => void calls.push([stop ? "stop" : "go", pids]), signals, table: () => table, pressure: () => pressure });
  await watch.look();
  table.push(...shell(40, 5, "lean.exe"), ...shell(50, 4, "cargo.exe"));
  pressure = "high";
  await watch.look();
  assert.deepEqual(calls, [["stop", [40, 41]], ["stop", [50, 51]]], "the earliest (pid 30) runs on");
  // The station ends: what is paused goes on, all in one call.
  await watch.close();
  assert.deepEqual(calls.slice(2), [["go", [40, 41, 50, 51]]]);
  assert.deepEqual(signals, [], "no SIGSTOP or SIGCONT where they do nothing");
});

test("closing_waits_for_what_is_paused_to_go_on_and_only_then_writes_down_none", async () => {
  let pressure: Pressure = "high";
  const table = [{ pid: 21, ppid: 20, pgid: 21, bytes: GiB / 2, command: "claude.exe" }, ...shell(30, 6, "lean.exe"), ...shell(40, 5, "lean.exe")];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const calls: string[] = [];
  const watch = windowsWatch({
    pause: async (pids, stop) => {
      calls.push(`${stop ? "stop" : "go"} ${pids.join(",")}`);
      if (!stop) await held;
      calls.push(`done ${pids.join(",")}`);
    },
    savePaused: async (pids) => void calls.push(`save [${pids.join(",")}]`),
    table: () => table, pressure: () => pressure,
  });
  await watch.look();
  assert.deepEqual(calls, ["stop 40,41", "done 40,41", "save [40,41]"]);
  pressure = "normal";
  let closed = false;
  const closing = watch.close().then(() => void (closed = true));
  await flush();
  assert.deepEqual(calls.slice(3), ["go 40,41"], "the record stays while the going-on is under way");
  assert.equal(closed, false, "not closed while the going-on is under way");
  release();
  await closing;
  assert.deepEqual(calls.slice(3), ["go 40,41", "done 40,41", "save []"]);
});

for (const where of ["table", "pause"] as const) test(`closing_while_a_look_is_at_its_${where}_leaves_nothing_paused`, async () => {
  const rows = [{ pid: 21, ppid: 20, pgid: 21, bytes: GiB / 2, command: "claude.exe" }, ...shell(30, 6, "lean.exe"), ...shell(40, 5, "lean.exe"), ...shell(50, 4, "cargo.exe")];
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const atHold = new Promise<void>((resolve) => (reached = resolve));
  let holding = true;
  const hold = async () => {
    if (!holding) return;
    holding = false;
    reached();
    await held;
  };
  const suspended = new Map<number, number>();
  const saved: number[][] = [];
  const watch = windowsWatch({
    pause: async (pids, stop) => {
      if (stop && where === "pause") await hold();
      for (const pid of pids) suspended.set(pid, (suspended.get(pid) ?? 0) + (stop ? 1 : -1));
    },
    savePaused: async (pids) => void saved.push(pids),
    table: async () => {
      if (where === "table") await hold();
      return rows;
    },
    pressure: () => "high",
  });
  const look = watch.look();
  await atHold;
  let closed = false;
  const closing = watch.close().then(() => void (closed = true));
  await flush();
  // A pause under way is waited for (and let go on after); a look held elsewhere is not, and pauses nothing more.
  assert.equal(closed, where === "table", where === "table" ? "the look is not waited for" : "the pause under way is");
  release();
  await closing;
  await look;
  assert.ok([...suspended.values()].every((n) => n === 0), `nothing left suspended: ${JSON.stringify([...suspended])}`);
  assert.deepEqual(saved.at(-1) ?? [], [], "and none written down as paused");
  if (where === "table") assert.equal(suspended.size, 0, "a look closing meanwhile pauses nothing");
});

test("pauses_and_goings_on_are_done_one_after_another_in_their_order", async () => {
  const calls: string[] = [];
  const gates: (() => void)[] = [];
  const watch = windowsWatch({
    pause: async (pids, stop) => {
      calls.push(`${stop ? "stop" : "go"} ${pids}`);
      await new Promise<void>((resolve) => gates.push(resolve));
      calls.push(`done ${pids}`);
    },
    table: () => [], pressure: () => "normal",
  });
  const first = watch.resumeSaved([7]);
  const second = watch.resumeSaved([8]);
  await flush();
  assert.deepEqual(calls, ["go 7"], "the second waits for the first");
  gates.shift()!();
  await first;
  await flush();
  assert.deepEqual(calls, ["go 7", "done 7", "go 8"]);
  gates.shift()!();
  await second;
});

test("what_a_station_before_paused_has_gone_on_before_the_first_look_and_before_its_record_goes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paused-win-"));
  try {
    const file = join(dir, "paused-commands.json");
    await writeFile(file, JSON.stringify([777, 778]));
    const events: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let asked = () => {};
    const going = new Promise<void>((resolve) => (asked = resolve));
    const watch: MemoryWatch = windowsWatch({
      pause: async (pids, stop) => {
        events.push(`${stop ? "stop" : "go"} ${pids.join(",")}`);
        asked();
        await held;
        events.push(`file there: ${existsSync(file)}`);
      },
      table: () => (events.push("table"), []), pressure: () => "normal",
      beforeFirstLook: () => resumePausedBefore(file, (pids) => watch.resumeSaved(pids)),
    });
    const look = watch.look();
    await going;
    await flush();
    assert.deepEqual(events, ["go 777,778"], "the first look waits for the going-on");
    release();
    await look;
    assert.deepEqual(events, ["go 777,778", "file there: true", "table"]);
    assert.equal(existsSync(file), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stopping_a_paused_command_ends_it_as_it_is", async () => {
  const scope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(Scope.provide(TestClock.make(), scope));
  const calls: string[] = [];
  const signals: [number, string][] = [];
  let pressure: Pressure = "high";
  let table = [{ pid: 21, ppid: 20, pgid: 21, bytes: GiB / 2, command: "claude.exe" }, ...shell(30, 3, "python.exe"), ...shell(40, 7, "python.exe")];
  const watch = windowsWatch({ clock, pause: async (pids, stop) => void calls.push(`${stop ? "stop" : "go"} ${pids}`), signals, table: () => table, pressure: () => pressure });
  await watch.look();
  assert.deepEqual(calls, ["stop 40,41"]);
  table = [{ pid: 21, ppid: 20, pgid: 21, bytes: GiB / 2, command: "claude.exe" }, ...shell(40, 7, "python.exe")];
  pressure = "critical";
  const look = watch.look();
  await flush();
  await Effect.runPromise(clock.adjust(`${STOP_GRACE_MS} millis`));
  await look;
  assert.deepEqual(signals, [[40, "SIGTERM"], [41, "SIGTERM"], [40, "SIGKILL"], [41, "SIGKILL"]]);
  assert.deepEqual(calls, ["stop 40,41"], "never let go on first: TerminateProcess ends a suspended one");
  await watch.close();
  assert.deepEqual(calls, ["stop 40,41"], "nothing left paused to let go on");
  await Effect.runPromise(Scope.close(scope, Exit.void));
});

test("the_runner_is_given_a_unit_at_once_its_exit_said_and_never_thrown", async () => {
  const runs: string[][] = [];
  const codes: (number | null)[] = [0, 1, null];
  const pause = runnerPause(async (args) => (runs.push(args), codes.shift() ?? 0));
  await pause([702, 703], true);
  await pause([702], false);
  await pause([9], false);
  assert.deepEqual(runs, [["--suspend", "702", "703"], ["--resume", "702"], ["--resume", "9"]]);
  const throwing = runnerPause(async () => {
    throw new Error("ENOENT");
  });
  await throwing([1], true);
});

test("a_long_unit_is_given_in_calls_a_command_line_holds", async () => {
  const runs: string[][] = [];
  const pause = runnerPause(async (args) => (runs.push(args), 0));
  const pids = Array.from({ length: PAUSE_PIDS_MOST + 5 }, (_, i) => 1000 + i);
  await pause(pids, true);
  assert.deepEqual(runs.map((r) => [r[0], r.length - 1]), [["--suspend", PAUSE_PIDS_MOST], ["--suspend", 5]]);
  assert.deepEqual(runs.flatMap((r) => r.slice(1)).map(Number), pids);
});
