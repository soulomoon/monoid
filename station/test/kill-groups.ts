// A group number selects candidates. Verify each live member before sending a signal.
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { runnerBinary } from "../src/platform/processes.ts";
import { type Processes, type ProcessRow, safe, same, signalVerified, unix, unverifiedError, validPid } from "./left-running.ts";

// Windows keeps a whole job in the object owned by its runner. Only that direct child's PID is a target.
// Query one PID at a time. A reused ID must not keep a different runner alive.
export function runnerPath(path: string) {
  return win32.resolve(path);
}

function windows(id: number): Processes {
  if (id === process.pid || id === process.ppid) throw new Error("protected job runner");
  const read = (pid: number): ProcessRow | undefined => {
    if (pid !== id || !validPid(pid)) throw new Error("unexpected job runner");
    const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'\n" +
      "Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "' | ForEach-Object { " +
      "if ($_.ProcessId -ne " + pid + " -or $_.ParentProcessId -ne " + process.pid + " -or " +
      "[IO.Path]::GetFullPath($_.ExecutablePath) -ne $env:TEST_RUNNER -or " +
      "$_.CommandLine -notmatch ' --job -- ') { throw 'unknown job' } " +
      "Write-Output $_.CreationDate.Ticks }",
    ], { encoding: "utf8", windowsHide: true, env: { ...process.env, TEST_RUNNER: runnerPath(runnerBinary()) } });
    if (result.status !== 0) throw new Error("could not verify job runner " + pid);
    const start = result.stdout.trim();
    if (/^\d+$/.test(start)) return { pid, ppid: process.pid, pgid: pid, start };
    // An incomplete CIM result is not proof of exit.
    if (start) throw new Error("unknown job runner " + pid);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    throw new Error("unverified job runner " + pid);
  };
  return {
    self: process.pid, parent: process.ppid,
    list: () => { const row = read(id); return row ? [row] : []; },
    read, owns: (pid) => pid === id,
    kill: (pid, signal) => process.kill(pid, signal),
  };
}

// Wait for processes without a ChildProcess handle as in native/runner/tests/runner.rs.
// One system wait per batch. A final scan verifies exit and finds anything forked during cleanup.
const waitUnix = `
import errno, os, select, sys, time
until = time.monotonic() + int(sys.argv[1]) / 1000
queue = select.kqueue() if sys.platform == 'darwin' else None
for pid in map(int, sys.argv[2:]):
    try:
        if queue:
            change = select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)
            events = queue.control([change], 1, max(0, until - time.monotonic()))
            if not events: sys.exit(1)
            event = events[0]
            if event.flags & select.KQ_EV_ERROR:
                if event.data != errno.ESRCH: sys.exit(1)
            elif not event.fflags & select.KQ_NOTE_EXIT:
                sys.exit(1)
        else:
            fd = os.pidfd_open(pid)
            if not select.select([fd], [], [], max(0, until - time.monotonic()))[0]: sys.exit(1)
            os.close(fd)
    except ProcessLookupError:
        pass
`;

function waitOthers(pids: number[], ms: number) {
  const result = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "$by=[DateTime]::UtcNow.AddMilliseconds(" + ms + "); " +
      "foreach ($id in @(" + pids.join(",") + ")) { $p=Get-Process -Id $id -ErrorAction SilentlyContinue; " +
      "if ($p -and !$p.WaitForExit([Math]::Max(0,[int]($by-[DateTime]::UtcNow).TotalMilliseconds))) { exit 1 } }"])
    : spawnSync("/usr/bin/python3", ["-I", "-c", waitUnix, String(ms), ...pids.map(String)]);
  if (result.status !== 0) throw new Error("could not confirm exit of " + pids.join(", ") + " (" +
    ((result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? result.status) + ")");
}

// Each recorded group stands on its own. Check the entire group before sending anything.
// A second scan finds children forked during cleanup, including those whose leader exited.
function cleanGroup(id: number, io: Processes, members: ProcessRow[], by: number, wait: typeof waitOthers) {
  const seen = new Map<number, ProcessRow>();
  const waitExiting = (pid: number) => {
    const ms = Math.min(Math.max(0, by - Date.now()), 50);
    if (ms <= 0) return;
    try {
      wait([pid], ms);
    } catch {
      // A live foreign process with an empty environment times out here; the caller rechecks io.read() and fails closed.
    }
  };
  while (members.length) {
    const owned: ProcessRow[] = [];
    for (const row of members) {
      if (!safe(id, io) || !safe(row.pid, io)) throw new Error("refusing shared group " + id);
      const old = seen.get(row.pid) ?? io.unfinished?.get(row.pid)?.row;
      if (old) throw new Error((same(old, row) ? "still running " : "reused pid ") + row.pid);
      if (!io.owns(row.pid)) {
        if (!io.read(row.pid)) continue;
        if (io.exiting?.(row.pid)) waitExiting(row.pid);
        const now = io.read(row.pid);
        if (!now) continue;
        if (!same(row, now)) throw new Error("reused pid " + row.pid);
        if (!io.owns(row.pid)) throw unverifiedError(io, row, "scan");
      }
      owned.push(row);
      seen.set(row.pid, row);
    }
    // Visit parents first so wrapper/fence shells cannot fork cleanup children as their children die.
    const depth = (row: ProcessRow) => {
      let n = 0;
      for (let p = seen.get(row.ppid); p; p = seen.get(p.ppid)) {
        if (++n > seen.size) throw new Error("invalid parent chain");
      }
      return n;
    };
    owned.sort((a, b) => depth(a) - depth(b));
    for (const row of owned) io.unfinished?.set(row.pid, { row });
    for (const row of owned) {
      const entry = io.unfinished?.get(row.pid);
      try {
        const sent = signalVerified(io, row, waitExiting);
        if (entry) entry.sent = sent;
      } catch (error) {
        if (entry) entry.refused = true;
        throw error;
      }
    }
    const live = owned.filter((row) => {
      const now = io.read(row.pid);
      if (now && !same(row, now)) throw new Error("reused pid " + row.pid);
      return now !== undefined;
    });
    if (live.length) {
      const left = by - Date.now();
      if (left <= 0) throw new Error("test process cleanup timed out");
      wait(live.map((p) => p.pid), left);
    }
    members = io.list().filter((row) => row.pgid === id);
  }
  for (const pid of seen.keys()) io.unfinished?.delete(pid);
}

// Node skips every later after hook if an earlier one throws. In admit this leaves
// referenced shell handles open. Fail the file and let the other owners close.
function failFile(error: unknown) {
  process.exitCode = 1;
  const code = (error as NodeJS.ErrnoException)?.code;
  const message = error instanceof Error ? error.message.split("\n")[0] : "unknown error";
  process.stderr.write("Error: test process cleanup failed: " + (code ?? message) + "\n");
}

export function finishGroups(pgids: Iterable<number | null | undefined>, timeoutMs: number,
  get: ((id: number) => Processes) | undefined = process.platform === "win32" ? windows : undefined,
  fail = failFile, wait = waitOthers,
) {
  const ids = [...new Set([...pgids].filter(validPid))];
  if (!ids.length) return;
  const by = Date.now() + timeoutMs;
  // Unix can share one initial process table. Windows verifies the runner inside each group's try.
  let shared: ProcessRow[] | undefined;
  if (!get) {
    try {
      const io = unix();
      shared = io.list();
      get = () => io;
    } catch (error) {
      fail(error);
      return;
    }
  }
  for (const id of ids) {
    try {
      const io = get(id);
      const rows = shared ?? io.list();
      cleanGroup(id, io, rows.filter((row) => row.pgid === id), by, wait);
    } catch (error) {
      fail(error);
    }
  }
}

export async function killGroups(pgids: Iterable<number | null>, timeoutMs = 5000): Promise<void> {
  finishGroups(pgids, timeoutMs);
}

export function killGroupOf(pid: number | null | undefined): void {
  finishGroups([pid], 5000);
}
