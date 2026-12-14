// Reading what a machine's commands and files say (api/host.ts's, for every machine): Rust's str methods as host.rs
// uses them.

/// Rust's str::trim (char::is_whitespace).
const WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const TRIM = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
export const trim = (s: string) => s.replace(TRIM, "");
const SPLIT = new RegExp(`[${WS}]+`);
export const firstWord = (s: string) => s.split(SPLIT).find((w) => w !== "") ?? "";
export const splitWords = (s: string) => s.split(SPLIT).filter((w) => w !== "");

/// str::parse::<u64>: digits (a `+` before them at most); none otherwise.
export const parseU64 = (s: string): number | null => (/^\+?[0-9]+$/.test(s) ? Number(s) : null);
/// str::parse::<f64> for what these commands write (no inf or nan here).
export const parseF64 = (s: string): number | null => (/^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(s) ? Number(s) : null);

/// What a system's memory left says of its pressure (where it has no level of its own): under a tenth available is high,
/// under 4% critical.
export function pressureOfAvailable(available: number | null, total: number | null): "normal" | "high" | "critical" | null {
  if (available === null || total === null || !(total > 0) || !(available >= 0) || available > total) return null;
  const share = available / total;
  return share < 0.04 ? "critical" : share < 0.1 ? "high" : "normal";
}

/// macOS's kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical. Warn is high only while the memory left
/// says so too (available and total, as pressureOfAvailable; high where they cannot be read): macOS warns while its
/// free pages are low, which it keeps them with file cache and the compressor, and a machine stayed in warn over 40
/// minutes with a quarter of its memory available, every task held back (#4355).
export function pressureOfLevel(level: string, available: number | null = null, total: number | null = null): "normal" | "high" | "critical" | null {
  switch (trim(level)) {
    case "1":
      return pressureOfAvailable(available, total) ?? "normal";
    case "2":
      return pressureOfAvailable(available, total) ?? "high";
    case "4":
      return "critical";
    default:
      return null;
  }
}

/// What the swap says of the memory's pressure (macOS): what the memory used counts leaves out what was swapped out, so a
/// machine paging hard can read as having memory left (2026-11-23: 66 GiB swapped on a 64 GiB machine, load 246, read
/// normal until it was too late). High while a quarter of the memory's size is swapped out and pages still go out,
/// critical at half; swap kept from before while nothing goes out says nothing. `outPerSecond`: pages swapped out a
/// second since the last look (null on the first).
export const SWAPPING_PAGES_PER_SECOND = 256;
export function pressureOfSwap(swapUsed: number | null, total: number | null, outPerSecond: number | null): "normal" | "high" | "critical" | null {
  if (swapUsed === null || total === null || !(total > 0) || !(swapUsed >= 0) || outPerSecond === null) return null;
  if (outPerSecond < SWAPPING_PAGES_PER_SECOND) return "normal";
  return swapUsed >= total / 2 ? "critical" : swapUsed >= total / 4 ? "high" : "normal";
}

/// `avg10=` of the `some` or `full` line of a Linux `/proc/pressure/*` file (percentage of wall time stalled over the
/// last 10 s); null where absent or malformed.
export function psiAvg10(text: string | null, which: "some" | "full"): number | null {
  if (text === null) return null;
  const line = text.split("\n").find((l) => l.startsWith(`${which} `));
  const raw = line?.match(/\bavg10=([0-9]+(?:\.[0-9]+)?)/)?.[1];
  if (raw === undefined) return null;
  const value = parseF64(raw);
  return value === null || !Number.isFinite(value) || value < 0 ? null : value;
}

/// What Linux `/proc/pressure/memory` (PSI) says of memory pressure: `MemAvailable` counts active file cache that is
/// refaulting under thrashing, so a swapless Linux station can freeze in direct reclaim and hit the kernel OOM killer
/// while `MemAvailable` stays between 4% and 10% (2026-11-25: pvg-office-1 hit 41-71% `full` stall and OOM-killed the
/// station while `MemAvailable` stayed in `high`). When `available/total` is below `PSI_TIGHT_SHARE` (or unknown),
/// `full avg10` >= 10% is high and >= 20% is critical, and so is `some avg10` >= 30% and >= 60%: on a many-core
/// machine the station's own thread can sit in direct reclaim while other threads still run, so `full` stays low
/// (2026-12-01: the station froze in `D` state with `full avg10` under 20%). >= 50% `full avg10` is critical
/// unconditionally.
export const PSI_FULL_HIGH = 10;
export const PSI_FULL_CRITICAL = 20;
export const PSI_FULL_SEVERE = 50;
export const PSI_SOME_HIGH = 30;
export const PSI_SOME_CRITICAL = 60;
export const PSI_TIGHT_SHARE = 0.25;
export function pressureOfMemoryPsi(text: string | null, available: number | null = null, total: number | null = null): "normal" | "high" | "critical" | null {
  const full = psiAvg10(text, "full");
  const some = psiAvg10(text, "some");
  if (full === null && some === null) return null;
  if (full !== null && full >= PSI_FULL_SEVERE) return "critical";
  const tight = available === null || total === null || !(total > 0) || !(available >= 0) || available > total
    ? true
    : available / total < PSI_TIGHT_SHARE;
  if (!tight) return "normal";
  const ofFull = full === null ? null : full >= PSI_FULL_CRITICAL ? "critical" : full >= PSI_FULL_HIGH ? "high" : "normal";
  const ofSome = some === null ? null : some >= PSI_SOME_CRITICAL ? "critical" : some >= PSI_SOME_HIGH ? "high" : "normal";
  return worsePressure(ofFull, ofSome);
}

/// What a swapless Linux machine's unreclaimable memory says of its pressure: with no swap, anonymous pages
/// (`AnonPages`) and shared memory (`Shmem`, tmpfs included) cannot be paged out, so once they fill most of the memory
/// the kernel reclaims only file cache, refaulting it in a loop that freezes every process in direct reclaim while
/// `MemAvailable` still flickers above a tenth (2026-12-01: 86% unreclaimable read normal, two more builds were let in
/// and 88% froze the machine). `AnonPages` leaves `Shmem` out, so the two add up. High at `SWAPLESS_ANON_HIGH` of the
/// memory, critical at `SWAPLESS_ANON_CRITICAL`; null with swap (`swapTotal > 0`) or a field missing. All four in one
/// unit (`/proc/meminfo`'s kB).
export const SWAPLESS_ANON_HIGH = 0.8;
export const SWAPLESS_ANON_CRITICAL = 0.88;
export function pressureOfSwaplessAnon(anonBytes: number | null, shmemBytes: number | null, swapTotal: number | null, total: number | null): "normal" | "high" | "critical" | null {
  if (swapTotal !== 0 || total === null || !(total > 0) || anonBytes === null || !(anonBytes >= 0)) return null;
  const share = (anonBytes + (shmemBytes !== null && shmemBytes > 0 ? shmemBytes : 0)) / total;
  return share >= SWAPLESS_ANON_CRITICAL ? "critical" : share >= SWAPLESS_ANON_HIGH ? "high" : "normal";
}

const RANK = { normal: 0, high: 1, critical: 2 } as const;
/// The worse of two readings (one unknown: the other).
export function worsePressure(a: "normal" | "high" | "critical" | null, b: "normal" | "high" | "critical" | null): "normal" | "high" | "critical" | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/// `vm_stat`'s "Swapouts" (pages swapped out since the machine started); null where it does not say.
export function swapoutsOf(vm: string | null): number | null {
  if (vm === null) return null;
  const m = vm.match(/^Swapouts:\s+(\d+)\.?\s*$/m);
  return m ? Number(m[1]) : null;
}

/// `sysctl -n vm.swapusage` ("total = 2048.00M  used = 657.06M  free = …"): the swap used (bytes); null where it does
/// not say.
export function swapUsedOf(text: string | null): number | null {
  const m = text?.match(/used = ([0-9.]+)M/);
  if (!m) return null;
  const mb = parseF64(m[1]!);
  return mb === null ? null : Math.round(mb * 1024 * 1024);
}

/// `ps -axo pid=,ppid=,pgid=,rss=,comm=`: each process with its resident memory (bytes).
export function parsePs(text: string): { pid: number; ppid: number; pgid: number; bytes: number; command: string }[] {
  const out: { pid: number; ppid: number; pgid: number; bytes: number; command: string }[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s?(.*)$/);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), bytes: Number(m[4]) * 1024, command: trim(m[5] ?? "") });
  }
  return out;
}

/// One Linux `/proc/<pid>/stat` line (`pid (comm) state ppid pgrp … rss …`, proc(5)) as `parsePs` gives a process,
/// its resident memory `rss` pages of `pageSize` bytes; null where it is cut short or malformed. `comm` is what lies
/// between the first `(` and the last `)`: a process names itself, spaces, newlines and parentheses included.
export function parseProcStat(stat: string, pageSize: number): { pid: number; ppid: number; pgid: number; bytes: number; command: string } | null {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = parseU64(trim(stat.slice(0, open)));
  // After comm: state (0), ppid (1), pgrp (2), … rss (21).
  const fields = splitWords(stat.slice(close + 1));
  if (pid === null || fields.length <= 21) return null;
  const ppid = parseU64(fields[1]!);
  const pgid = parseU64(fields[2]!);
  // rss is signed in the kernel (`%ld`) and can read negative for a moment; parseU64 refuses that.
  const rss = parseU64(fields[21]!);
  if (ppid === null || pgid === null || rss === null || !(pageSize > 0)) return null;
  return { pid, ppid, pgid, bytes: rss * pageSize, command: stat.slice(open + 1, close) };
}

/// Whether `n` can be a memory page size: a power of two from 4 KiB to 1 GiB.
export const isPageSize = (n: number | null): n is number => n !== null && Number.isInteger(n) && n >= 4096 && n <= 2 ** 30 && (n & (n - 1)) === 0;

/// The memory page size (`AT_PAGESZ`, 6) in a Linux `/proc/<pid>/auxv`: (type, value) pairs of `wordBytes` words each,
/// ended by `AT_NULL` (0). Null where it is absent or cut short, or no page size (`isPageSize`).
export function parseAuxvPageSize(bytes: Uint8Array, wordBytes: 4 | 8, littleEndian: boolean): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number) => (wordBytes === 8 ? Number(view.getBigUint64(at, littleEndian)) : view.getUint32(at, littleEndian));
  for (let at = 0; at + 2 * wordBytes <= bytes.byteLength; at += 2 * wordBytes) {
    const type = word(at);
    if (type === 0) return null;
    if (type !== 6) continue;
    const size = word(at + wordBytes);
    return isPageSize(size) ? size : null;
  }
  return null;
}

/// `top -l 1 -stats pid,mem`: each process's footprint (bytes) as top says it (27M, 3056K, 1.2G, a + or - after it).
export function parseTopMem(text: string): Map<number, number> {
  const out = new Map<number, number>();
  const unit: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/);
    if (m) out.set(Number(m[1]), Math.round(Number(m[2]) * unit[m[3]!]!));
  }
  return out;
}

/// The number after `label:` in `text` (vm_stat and /proc/meminfo); null if absent or unreadable.
export function fieldOrNull(text: string, label: string): number | null {
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${label}:`)) continue;
    return parseU64(firstWord(trim(line.slice(label.length + 1)).replace(/\.+$/, "")));
  }
  return null;
}

/// proc_stat_ticks: CPU time from /proc/stat's first line; waiting on disks (iowait) counts as idle, as top counts it.
export function procStatTicks(stat: string): [busy: number, total: number] | null {
  const line = stat.split("\n").find((l) => l.startsWith("cpu "));
  if (line === undefined) return null;
  const v = splitWords(line).slice(1, 9).map(parseU64).filter((n): n is number => n !== null);
  if (v.length < 4) return null;
  const total = v.reduce((a, b) => a + b, 0);
  const idle = v[3]! + (v[4] ?? 0);
  return [total - idle, total];
}

/// Which process a pid is, as Linux's /proc tells it with no clock read (platform `processIdentity`): this boot's id
/// (`/proc/sys/kernel/random/boot_id`), the process's start in clock ticks since boot (`/proc/<pid>/stat` field 22) and
/// that start on the machine's clock (`/proc/stat` btime, USER_HZ 100 on every Linux), its thread group (`/proc/<pid>/status`
/// `Tgid`: a thread's id is a pid too, and signal 0 reaches it) and whether it is a zombie (`State: Z`). None when the
/// files do not say it.
export function procIdentityOf(bootId: string | null, stat: string | null, status: string | null, procStat: string | null): { bootId: string; startTicks: number; startedAt: number | null; tgid: number; zombie: boolean } | null {
  const boot = bootId?.trim() ?? "";
  if (boot === "" || stat === null || status === null) return null;
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  // After comm: state (field 3, index 0) … starttime (field 22, index 19).
  const startTicks = parseU64(splitWords(stat.slice(close + 1))[19] ?? "");
  const tgid = parseU64(/^Tgid:\s*(\d+)/m.exec(status)?.[1] ?? "");
  const state = /^State:\s*(\S)/m.exec(status)?.[1];
  if (startTicks === null || tgid === null || state === undefined) return null;
  const btime = parseU64(/^btime\s+(\d+)/m.exec(procStat ?? "")?.[1] ?? "");
  return { bootId: boot, startTicks, startedAt: btime === null ? null : btime * 1000 + startTicks * 10, tgid, zombie: state === "Z" };
}

/// lsof -Fn's names of the sockets listening at `port`: `n127.0.0.1:8085`, `n[::1]:8085`, `n*:8085` → the addresses.
export function parseLsof(text: string, port: number): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("n")) continue;
    const name = line.slice(1).trim();
    const at = name.lastIndexOf(":");
    if (at < 0 || Number(name.slice(at + 1)) !== port) continue;
    const address = name.slice(0, at).replace(/^\[|\]$/g, "");
    if (!found.includes(address)) found.push(address);
  }
  return found;
}

/// How long the input has been idle (ms) by what `ioreg -c IOHIDSystem -r -k HIDIdleTime` says (its first
/// HIDIdleTime, in ns); none when it says none.
export function idleOfIoreg(text: string): number | null {
  const m = /"HIDIdleTime"\s*=\s*([0-9]+)/.exec(text);
  return m === null ? null : Number(m[1]) / 1e6;
}

/// The mount points `mount` lists (macOS: `<what> on <where> (<type>, <flags>)`) besides the machine's own volumes: its
/// root, the system's volumes under /System/Volumes, its devices.
export function parseMounts(out: string): string[] {
  const found: string[] = [];
  for (const line of out.split("\n")) {
    const at = / on (\/.*?) \([^()]*\)$/.exec(line)?.[1];
    if (at === undefined || at === "/" || at === "/dev" || at.startsWith("/System/Volumes/")) continue;
    found.push(at);
  }
  return found;
}

/// Whether a Linux kernel command line marks a Monoid Machine station VM (`monoid.vm=station` as a whole word).
export function isMonoidStationVm(cmdline: string): boolean {
  return splitWords(cmdline).includes("monoid.vm=station");
}

/// Whether `answer` is a well-formed dom0 elastic memory response (`boot`, `plugged`, `max` finite byte counts).
export function isDom0MemAnswer(answer: unknown): answer is { boot: number; plugged: number; max: number } {
  if (typeof answer !== "object" || answer === null) return false;
  const { boot, plugged, max } = answer as { boot?: unknown; plugged?: unknown; max?: unknown };
  return (
    typeof boot === "number" &&
    typeof plugged === "number" &&
    typeof max === "number" &&
    Number.isFinite(boot) &&
    Number.isFinite(plugged) &&
    Number.isFinite(max) &&
    boot > 0 &&
    plugged >= 0
  );
}

/// Applies dom0's elastic memory answer (`boot`, `plugged`, `max` in bytes) to meminfo memory: adds unplugged headroom
/// (`max - (boot + plugged)`) to `totalBytes` while keeping `usedBytes` and other fields unchanged.
export function elasticMemory<T extends { totalBytes: number; usedBytes: number; known?: boolean }>(memory: T, answer: unknown): T {
  if (memory.known === false || !isDom0MemAnswer(answer)) return memory;
  const held = answer.boot + answer.plugged;
  if (!(answer.max > held)) return memory;
  return { ...memory, totalBytes: memory.totalBytes + (answer.max - held) };
}

/// Maps a remote rescue daemon's `ping` `{ os, arch }` (Rust `std::env::consts` or Node names)
/// to its release platform key in `rescue.json`.
export function rescuePlatformKey(os: unknown, arch: unknown): string | null {
  const o = typeof os === "string" ? os.trim().toLowerCase() : "";
  const a = typeof arch === "string" ? arch.trim().toLowerCase() : "";
  if ((o === "macos" || o === "darwin") && (a === "aarch64" || a === "arm64")) return "darwin-arm64";
  if (o === "linux" && (a === "x86_64" || a === "x64")) return "linux-x64";
  if (o === "linux" && (a === "aarch64" || a === "arm64")) return "linux-arm64";
  if ((o === "windows" || o === "win32") && (a === "x86_64" || a === "x64")) return "win32-x64";
  if ((o === "windows" || o === "win32") && (a === "aarch64" || a === "arm64")) return "win32-arm64";
  return null;
}

const INSPECT_TOOLS = new Set(["ps", "pgrep", "pkill", "grep", "egrep", "fgrep", "rg"]);
const isSpace = (ch: string | undefined) => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";

/// Whether a process command line carries `--user-data-dir=<profile>` for one of `profiles` (with token boundaries,
/// optional quotes, and inspection commands excluded so a search for the path never matches itself).
export function cmdlineUsesProfile(cmdline: string, profiles: readonly string[], ignoreCase = false): boolean {
  const trimmed = trim(cmdline);
  if (trimmed === "" || profiles.length === 0) return false;
  let firstEnd = 0;
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const close = trimmed.indexOf(trimmed[0]!, 1);
    firstEnd = close > 0 ? close : trimmed.length;
  } else {
    while (firstEnd < trimmed.length && !isSpace(trimmed[firstEnd])) firstEnd++;
  }
  const first = (trimmed[0] === '"' || trimmed[0] === "'" ? trimmed.slice(1, firstEnd) : trimmed.slice(0, firstEnd)).toLowerCase();
  const base = first.slice(Math.max(first.lastIndexOf("/"), first.lastIndexOf("\\")) + 1).replace(/\.exe$/, "");
  if (INSPECT_TOOLS.has(base)) return false;

  const hay = ignoreCase ? trimmed.toLowerCase() : trimmed;
  const flag = "--user-data-dir=";
  for (const rawProfile of profiles) {
    if (rawProfile === "") continue;
    let needle = ignoreCase ? rawProfile.toLowerCase() : rawProfile;
    while (needle.length > 1 && (needle.endsWith("/") || needle.endsWith("\\"))) needle = needle.slice(0, -1);
    let from = 0;
    while (from < hay.length) {
      const idx = hay.indexOf(flag, from);
      if (idx < 0) break;
      from = idx + flag.length;
      const prev = idx > 0 ? hay[idx - 1] : undefined;
      if (prev !== undefined && !isSpace(prev) && prev !== '"' && prev !== "'") continue;
      const outerQuote = prev === '"' || prev === "'" ? prev : "";
      const valStart = idx + flag.length;
      const innerQuote = outerQuote === "" && (hay[valStart] === '"' || hay[valStart] === "'") ? hay[valStart]! : "";
      const pathStart = innerQuote !== "" ? valStart + 1 : valStart;
      if (!hay.startsWith(needle, pathStart)) continue;
      let after = pathStart + needle.length;
      if (!needle.endsWith("/") && !needle.endsWith("\\")) {
        while (after < hay.length && (hay[after] === "/" || hay[after] === "\\")) after++;
      }
      const quote = innerQuote || outerQuote;
      if (quote !== "") {
        if (hay[after] === quote && (after + 1 === hay.length || isSpace(hay[after + 1]))) return true;
      } else if (after === hay.length || isSpace(hay[after])) {
        return true;
      }
    }
  }
  return false;
}
