// The station process before this one (a launcher's handover): it holds the sessions, the agents'
// door, Slack's socket and the mesh's fixed port until it exits. What only one process may have waits for it to be
// gone; making the parts must not (the launcher stops the old process once this one says it is ready).
//
// Which process, not only which pid (FB-139): the pid run/hub.json names may be another program's by the time this one
// starts (after the machine restarted, a Raspberry Pi's root tailscaled had a thread of the old station's 1069; this
// user's systemd, dbus or ssh-agent may as well), and a process of another user (signal 0: EPERM) is never this data
// directory's station. hub.json says which process wrote it (`ownMark`): Linux's boot and the process's start in clock
// ticks (exact, no clock read), and when it started everywhere (`startedAt`). One whose pid is there but is not that
// process is no previous station: nothing waits for it. A hub.json from before (`{"pid":N}`) is judged by when it was
// written: a process that started after that is not the one that wrote it (a restart of the machine always is).
// Pion: station_ops previous.pion, read by host_main lifecycle.pion `owner`.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import type { ProcessIdentity } from "../platform/index.ts";
import { log } from "./log.ts";
import { wall } from "./fibers.ts";

/// How long the previous station process is waited for before its sessions are taken up all the same.
export const PREVIOUS_LIMIT_MS = 40_000;

/// How long what waits for it to exit (`previousExited`: backfills, the vault's writes, hand-overs) waits at most: a
/// station process that is still that process this long after the next took its sessions is one the launcher could not
/// end (stuck in the kernel: it lets one go `kill_grace` after SIGKILL) or one with no launcher; past it what waits goes
/// on beside it, said in the log, rather than never (a new chat's index waits on it).
export const PREVIOUS_EXIT_LIMIT_MS = 5 * 60_000;

/// How far a process's start as the system tells it may be past when hub.json says it started (or was written): clocks
/// read two ways, and ps says whole seconds.
const STARTED_SLACK_MS = 10_000;

/// What run/hub.json says of the process holding the sessions (written by `ownMark`).
export type HubMark = { pid: number; startedAt?: number; bootId?: string; procStartTicks?: number };

/// What the system says of the process at a pid now: whether signal 0 reaches it as this user's (`ours`), it is not
/// there (`gone`) or it is another user's (`foreign`), and, where it says them, which process it is and when it started.
export type Seen = { signal: "ours" | "gone" | "foreign"; identity: ProcessIdentity | null; startedAt: number | null };

/// Whether the process a mark names is there: `there`, `gone`, or `other` (its pid is another process's now). Nothing
/// unknown is taken for `other`: what cannot be told is `there`, as before identities were written.
export function judge(mark: HubMark, writtenAt: number | null, seen: Seen): "there" | "gone" | "other" {
  if (seen.signal === "gone") return "gone";
  if (seen.signal === "foreign") return "other";
  const id = seen.identity;
  if (id !== null) {
    if (id.tgid !== mark.pid) return "other";
    if (id.zombie) return "gone";
    if (mark.bootId !== undefined && mark.bootId !== id.bootId) return "other";
    if (mark.bootId !== undefined && mark.procStartTicks !== undefined) return mark.procStartTicks === id.startTicks ? "there" : "other";
  }
  const by = mark.startedAt ?? writtenAt;
  const started = id?.startedAt ?? seen.startedAt;
  return by !== null && started !== null && started > by + STARTED_SLACK_MS ? "other" : "there";
}

/// Signal 0 to `pid`: this user's process there, none there, or another user's.
function signal(pid: number): Seen["signal"] {
  try {
    process.kill(pid, 0);
    return "ours";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" ? "foreign" : "gone";
  }
}

/// How the system is asked (tests give their own).
/// `identity` at once (before the station serves), `identitySoon` off the station's thread (while it waits).
export type Probe = {
  signal(pid: number): Seen["signal"];
  identity(pid: number): ProcessIdentity | null;
  identitySoon(pid: number): Promise<ProcessIdentity | null>;
  startTimeOf(pid: number): Promise<number | null>;
};
const system: Probe = { signal, identity: (pid) => platform.processIdentity(pid), identitySoon: (pid) => platform.processIdentitySoon(pid), startTimeOf: (pid) => platform.startTimeOf(pid) };

/// This process's mark for run/hub.json, read once as it starts (`Previous`).
export function ownMark(probe: Probe = system, pid = process.pid, startedAt = Math.round(wall.now() - process.uptime() * 1000)): string {
  const id = probe.identity(pid);
  const mark: HubMark = id === null ? { pid, startedAt } : { pid, startedAt, bootId: id.bootId, procStartTicks: id.startTicks };
  return JSON.stringify(mark) + "\n";
}

/// What a run/ file naming a process says of it, and when it was written; null when it names none.
export function readMark(file: string): { mark: HubMark; writtenAt: number | null } | null {
  let raw: unknown;
  let writtenAt: number | null = null;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")); // sync: read once, before the station serves
    writtenAt = statSync(file).mtimeMs; // sync: the same
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.pid !== "number" || !Number.isSafeInteger(r.pid) || r.pid <= 0) return null;
  const mark: HubMark = { pid: r.pid };
  if (typeof r.startedAt === "number" && Number.isFinite(r.startedAt)) mark.startedAt = r.startedAt;
  if (typeof r.bootId === "string" && r.bootId !== "") mark.bootId = r.bootId;
  if (typeof r.procStartTicks === "number" && Number.isSafeInteger(r.procStartTicks)) mark.procStartTicks = r.procStartTicks;
  return { mark, writtenAt };
}

/// Whether the process a run/ file names is there now, by what the system says at once (no start time where only ps
/// would tell it): held.ts, and the first look of `previousProcess`.
export function thereNow(read: { mark: HubMark; writtenAt: number | null }, probe: Probe = system): "there" | "gone" | "other" {
  const sig = probe.signal(read.mark.pid);
  return judge(read.mark, read.writtenAt, { signal: sig, identity: sig === "ours" ? probe.identity(read.mark.pid) : null, startedAt: null });
}

/// The station process before this one and its end: `pid` none when none holds the sessions (the one before let go of
/// them as it stopped, none ran, or the pid hub.json names is another process's now), `gone` once it is gone or has
/// been waited for long enough, `there` whether it is still that process (signal 0 and, where the system says it at
/// each look, the same identity: one that became a zombie or whose pid another process took meanwhile is not).
export type PreviousProcess = { pid: number | null; gone: Promise<void>; there?: (pid: number) => Promise<boolean> | boolean };

/// The station process that held the sessions before (run/hub.json).
export function previousProcess(run: string, probe: Probe = system, sleep = wall.sleep, now = wall.now): PreviousProcess {
  const read = readMark(join(run, "hub.json"));
  if (read === null || read.mark.pid === process.pid) return { pid: null, gone: Promise.resolve() };
  const { pid } = read.mark;
  const sig = probe.signal(pid);
  const identity = sig === "ours" ? probe.identity(pid) : null;
  const first = judge(read.mark, read.writtenAt, { signal: sig, identity, startedAt: null });
  if (first !== "there") {
    if (first === "other") log.info("hub", "the pid run/hub.json names is another process now; not waited for", { ...read.mark, signal: sig });
    return { pid: null, gone: Promise.resolve() };
  }
  let other = false;
  const there = async (p: number) => {
    if (other) return false;
    const now = probe.signal(p);
    if (now !== "ours") return false;
    if (identity === null) return true;
    const seen = judge(read.mark, read.writtenAt, { signal: now, identity: await probe.identitySoon(p), startedAt: null });
    if (seen === "other") {
      other = true;
      log.info("hub", "the pid run/hub.json names became another process while it was waited for", { ...read.mark });
    }
    return seen === "there";
  };
  // Where no identity was read at once (macOS, Windows), its start is asked of the system before anything waits.
  const told = identity !== null ? Promise.resolve() : probe.startTimeOf(pid).then(
    (startedAt) => {
      if (judge(read.mark, read.writtenAt, { signal: probe.signal(pid), identity: null, startedAt }) !== "other") return;
      other = true;
      log.info("hub", "the pid run/hub.json names is another process now; not waited for", { ...read.mark, startedAtNow: startedAt });
    },
    () => {},
  );
  return { pid, there, gone: told.then(() => gone(pid, there, sleep, now)) };
}

/// `gone` lets the station take up sessions after a timeout. Backfills have no such urgency: keep them from competing
/// for the database until the old process actually exits, even if that timeout has passed, PREVIOUS_EXIT_LIMIT_MS at
/// most in all (counted in the waits slept, so a test's sleep counts them too).
export async function previousExited(previous: PreviousProcess, isAlive: (pid: number) => Promise<boolean> | boolean = previous.there ?? ((pid: number) => signal(pid) === "ours"), sleep = wall.sleep): Promise<void> {
  await previous.gone;
  if (previous.pid === null) return;
  let waited = PREVIOUS_LIMIT_MS;
  // (a sync answer taken at once: a look that need not wait is not put off a turn)
  for (let alive = isAlive(previous.pid); alive instanceof Promise ? await alive : alive; alive = isAlive(previous.pid)) {
    if (waited >= PREVIOUS_EXIT_LIMIT_MS) {
      log.error("hub", "the previous station process is still there; what waited for it to exit goes on beside it", { pid: previous.pid, waitedMs: waited });
      return;
    }
    await sleep(100);
    waited += 100;
  }
}

/// Waits for process `pid` to be gone, PREVIOUS_LIMIT_MS at most.
async function gone(pid: number, there: (pid: number) => Promise<boolean>, sleep: (ms: number) => Promise<void>, now: () => number) {
  if (!(await there(pid))) return;
  log.info("hub", "waiting for the previous station process to hand over", { pid });
  const until = now() + PREVIOUS_LIMIT_MS;
  // A process's end can only be looked for (another program's: the machine's time): every 100 ms, for the seconds a
  // handover takes.
  while ((await there(pid)) && now() < until) await sleep(100);
  if (await there(pid)) log.warn("hub", "the previous station process is still there; taking up its sessions all the same", { pid });
}
