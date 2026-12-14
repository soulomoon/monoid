// Process identities for cleanup and the synchronous exit check in setup-env.mjs.
// Neither command lines nor environment values leave the lookup.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";

// Give nested test files a new mark as well. An inherited mark cannot authorize cleanup.
let registered: string | undefined;
export function markTestFile() {
  registered ??= randomUUID();
  process.env.STILLFAIL_TEST_FILE = registered;
  return registered;
}

export function requireTestFile() {
  if (!registered || process.env.STILLFAIL_TEST_FILE !== registered) throw new Error("From station, run node --import ./test/setup-env.mjs --test test/<file>.test.ts");
  return registered;
}

export const validPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;

export type ProcessRow = { pid: number; ppid: number; pgid: number; start: string };
export type ExitRecord = { row: ProcessRow; refused?: boolean; sent?: boolean };
// Shared with setup-env's synchronous exit hook only while cleanup is incomplete.
const unfinished = new Map<number, ExitRecord>();
export type Processes = {
  self: number;
  parent: number;
  unfinished?: Map<number, ExitRecord>;
  list: () => ProcessRow[];
  read: (pid: number) => ProcessRow | undefined;
  owns: (pid: number) => boolean;
  exiting?: (pid: number) => boolean;
  whyUnowned?: (pid: number) => string;
  comm?: (pid: number) => string | null;
  kill: (pid: number, signal: NodeJS.Signals) => void;
};

export function procFile(proc: string, pid: number, file: string, read = (path: string) => readFileSync(path, "utf8")) {
  try {
    return read(proc + "/" + pid + "/" + file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // hidepid can deny stat as well as environ for unrelated processes.
    if (code === "ESRCH" || code === "ENOENT" || code === "EACCES" || code === "EPERM") return null;
    throw error;
  }
}

function linuxStat(pid: number, stat: string | null) {
  if (!stat) return;
  const end = stat.lastIndexOf(")");
  if (end < 0 || !stat.startsWith(pid + " (")) throw new Error("bad stat for pid " + pid);
  const fields = stat.slice(end + 2).split(" ");
  if (!/^\d+$/.test(fields[19] ?? "")) throw new Error("bad stat for pid " + pid);
  // Linux do_task_stat() emits ppid=0 pgid=-1 sid=-1 when !pid_alive(task) during release_task().
  if (fields[0] === "Z" || fields[0] === "X" || fields[2] === "-1") return;
  if (!/^\d+$/.test(fields[1] ?? "") || !/^\d+$/.test(fields[2] ?? "")) throw new Error("bad stat for pid " + pid);
  return fields;
}

export function linuxRow(pid: number, stat = procFile("/proc", pid, "stat")): ProcessRow | undefined {
  const fields = linuxStat(pid, stat);
  if (!fields) return;
  return { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), start: fields[19]! };
}

function ps(args: string[]) {
  const r = spawnSync("/bin/ps", args, { encoding: "utf8", maxBuffer: 64 << 20, env: { LC_ALL: "C" } });
  if (r.status === 1 && !r.stdout && !r.stderr) return "";
  if (r.status !== 0) throw new Error("could not read process identity");
  return r.stdout.trim();
}

function macRows(pid?: number): ProcessRow[] {
  const out = ps([...(pid === undefined ? ["-x"] : ["-p", String(pid)]), "-o", "pid=,ppid=,pgid=,state=,lstart="]);
  return out ? out.split("\n").flatMap((line) => {
    const [id, parent, group, state, ...start] = line.trim().split(/\s+/);
    if (!start.length) throw new Error("missing process start time");
    return state!.startsWith("Z") ? [] : [{ pid: Number(id), ppid: Number(parent), pgid: Number(group), start: start.join(" ") }];
  }) : [];
}

// ps -E cannot distinguish a mark in argv from a real environment entry.
// KERN_PROCARGS2 returns the executable path, argv and the environment. Return only matching PIDs.
export const macEnvironment = String.raw`
import ctypes, errno, json, sys

def marked(buf, size, mark):
    if not mark or size < 4 or size > len(buf): return False
    argc = int.from_bytes(buf[:4], sys.byteorder, signed=True)
    at = buf.find(0, 4, size)
    if argc <= 0 or at <= 4: return False
    while at < size and buf[at] == 0: at += 1
    for _ in range(argc):
        end = buf.find(0, at, size)
        if end < 0: return False
        at = end + 1
    key = b"STILLFAIL_TEST_FILE="
    values = []
    while at < size and buf[at] != 0:
        end = buf.find(0, at, size)
        if end < 0: return False
        if buf.startswith(key, at, end): values.append(buf[at + len(key):end])
        at = end + 1
    return values == [mark.encode()]

def matches(pid, mark, sysctl):
    if not 1 < pid <= 0x7fffffff:
        return False
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    # An exec between the size and data calls can outgrow the buffer.
    for _ in range(3):
        size = ctypes.c_size_t()
        if sysctl(mib, 3, None, ctypes.byref(size), None, 0) == 0:
            if size.value < 4: return False
            buf = bytearray(size.value)
            dest = (ctypes.c_char * len(buf)).from_buffer(buf)
            if sysctl(mib, 3, dest, ctypes.byref(size), None, 0) == 0:
                return marked(buf, size.value, mark)
        code = ctypes.get_errno()
        if code == errno.ENOMEM: continue
        if code in (errno.ESRCH, errno.EACCES, errno.EPERM, errno.EINVAL): return False
        raise OSError(code, "cannot verify test process")
    return False

def declare(sysctl):
    sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p,
                       ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
    sysctl.restype = ctypes.c_int
    return sysctl
`;

function macMatches(mark: string, pids: number[]) {
  if (!mark || !pids.length) return new Set<number>();
  const script = macEnvironment + `
pids, mark = json.load(sys.stdin)
sysctl = declare(ctypes.CDLL(None, use_errno=True).sysctl)
print(json.dumps([pid for pid in pids if matches(pid, mark, sysctl)]))
`;
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", script], {
    input: JSON.stringify([pids, mark]), encoding: "utf8", env: {},
  });
  if (result.status !== 0) throw new Error("could not verify test processes on macOS");
  const matches: unknown = JSON.parse(result.stdout);
  const requested = new Set(pids);
  if (!Array.isArray(matches) || !matches.every((pid) => validPid(pid) && requested.has(pid))) {
    throw new Error("invalid process list on macOS");
  }
  return new Set<number>(matches);
}

export function unix(mark = requireTestFile(), proc = "/proc", linux = process.platform === "linux"): Processes {
  const read = (pid: number) => linux ? linuxRow(pid, procFile(proc, pid, "stat")) : macRows(pid)[0];
  const whyUnowned = (pid: number) => {
    let raw: string;
    try {
      raw = readFileSync(proc + "/" + pid + "/environ", "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES") return "eacces";
      if (code === "EPERM") return "eperm";
      if (code === "ENOENT") return "enoent";
      if (code === "ESRCH") return "esrch";
      return "unknown";
    }
    if (raw === "") return "empty";
    const entries = raw.split("\0").filter((v) => v.startsWith("STILLFAIL_TEST_FILE="));
    if (entries.length === 0) return "no-mark";
    if (entries.length > 1) return "multi-mark";
    if (entries[0] !== "STILLFAIL_TEST_FILE=" + mark) return "other-mark";
    return "unknown";
  };
  return {
    self: process.pid, parent: process.ppid, unfinished,
    list: () => linux ? readdirSync(proc).map(Number).filter(validPid).flatMap((pid) => read(pid) ?? []) : macRows(),
    read,
    comm: (pid) => linux ? procFile(proc, pid, "comm") : ps(["-p", String(pid), "-o", "comm="]),
    owns: (pid) => {
      if (!linux) return macMatches(mark, [pid]).has(pid);
      const entries = procFile(proc, pid, "environ")?.split("\0").filter((v) => v.startsWith("STILLFAIL_TEST_FILE="));
      return !!mark && entries?.length === 1 && entries[0] === "STILLFAIL_TEST_FILE=" + mark;
    },
    // Linux task_dump_owner() resets /proc/<pid>/environ to root-owned (EACCES for non-root) or empty "" during exit_mm().
    exiting: linux ? (pid) => {
      const why = whyUnowned(pid);
      return why === "empty" || why === "eacces" || why === "enoent" || why === "esrch";
    } : undefined,
    whyUnowned: linux ? whyUnowned : undefined,
    kill: (pid, signal) => process.kill(pid, signal),
  };
}

export const safe = (pid: unknown, io: Processes): pid is number => validPid(pid) && pid !== io.self && pid !== io.parent;
export const same = (a: ProcessRow, b: ProcessRow) => a.pid === b.pid && a.start === b.start && a.pgid === b.pgid;

export function signalVerified(io: Processes, row: ProcessRow, waitExiting?: (pid: number) => void) {
  if (!safe(row.pid, io)) throw new Error("protected pid " + row.pid);
  let ours = io.owns(row.pid);
  let now = io.read(row.pid);
  if (!now) return false;
  // The parent shell can exit between the scan and the send. Adoption preserves identity.
  if (!same(row, now)) throw new Error("process changed before cleanup " + row.pid);
  if (!ours) {
    if (io.exiting?.(row.pid) && waitExiting) waitExiting(row.pid);
    ours = io.owns(row.pid);
    now = io.read(row.pid);
    if (!now) return false;
    if (!same(row, now)) throw new Error("process changed before cleanup " + row.pid);
    if (!ours) throw unverifiedError(io, row, "signal");
  }
  try {
    io.kill(row.pid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export function leftRunning(mark: string, { platform = process.platform as string, proc = "/proc", self = process.pid } = {}): ProcessRow[] {
  const linux = platform === "linux";
  if (!linux) {
    const rows = macRows().filter((row) => validPid(row.pid) && row.pid !== self);
    const found = macMatches(mark, rows.map((row) => row.pid));
    return rows.filter((row) => found.has(row.pid));
  }
  const io = unix(mark, proc, true);
  let entries: string[];
  try {
    entries = readdirSync(proc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const left: ProcessRow[] = [];
  for (const pid of entries.map(Number).filter(validPid)) {
    if (pid === self) continue;
    if (!io.owns(pid)) continue;
    const row = io.read(pid);
    if (row) left.push(row);
  }
  return left;
}

// A name helps diagnose leaks. It never authorizes a signal. Omit paths and control characters.
function commName(row: ProcessRow, io: Processes): string | undefined {
  try {
    const comm = io.comm?.(row.pid);
    if (comm) {
      const name = posix.basename(comm.trim()).replace(/[\x00-\x1f\x7f]/g, "?");
      const now = io.read(row.pid);
      if (name && now && same(row, now)) return name;
    }
  } catch {
    // A process can disappear while reading its name. Still report the cleanup outcome.
  }
  return undefined;
}

export function unverifiedError(io: Processes, row: ProcessRow, stage: "scan" | "signal"): Error {
  const name = commName(row, io);
  const why = io.whyUnowned?.(row.pid);
  return new Error([
    "unverified pid " + row.pid,
    ...(name ? ["comm=" + name] : []),
    ...(why ? ["why=" + why] : []),
    "stage=" + stage,
  ].join(" "));
}

function label(row: ProcessRow, io: Processes) {
  const name = commName(row, io);
  return name ? row.pid + " (" + name + ")" : String(row.pid);
}

// A mark alone proves a leak. An orphan needs an earlier verified group identity as well.
// Recheck each link before signalling, leaves first. No asynchronous work can finish in the exit hook.
export function finishLeft(left: ProcessRow[], io: Processes): string[] {
  const rows = new Map(left.map((row) => [row.pid, row]));
  const depth = (row: ProcessRow) => {
    let n = 1;
    while (row.ppid !== io.self) {
      const parent = rows.get(row.ppid);
      if (!parent || !safe(parent.pid, io) || ++n > rows.size) return 0;
      row = parent;
    }
    return n;
  };
  return left.map((row) => ({ row, n: depth(row) })).sort((a, b) => b.n - a.n).map(({ row, n }) => {
    const target = label(row, io);
    let status = "unverified";
    const first = io.unfinished?.get(row.pid);
    if (first && (first.refused || !same(row, first.row))) return target + " unverified";
    if (first?.sent) return target + " already signalled";
    try {
      if (n || first) {
        let link = row;
        while (n && link.ppid !== io.self) {
          link = rows.get(link.ppid)!;
          const prior = io.unfinished?.get(link.pid);
          const now = io.read(link.pid);
          if (prior && (prior.refused || !same(link, prior.row))) throw new Error();
          if (!now || !same(link, now) || link.ppid !== now.ppid || !io.owns(link.pid)) throw new Error();
        }
        status = signalVerified(io, row) ? "signalled" : "gone";
      }
    } catch {
      status = "not signalled";
    }
    return target + " " + status;
  });
}
