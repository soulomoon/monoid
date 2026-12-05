// A V8 CPU profile of the running station, asked for from the command line (`stillfail cpu-profile [seconds]`):
// samples the main thread's JS stack with `node:inspector/promises` (`Profiler.start`/`Profiler.stop`, never SIGUSR1,
// which the station uses for draining), to be opened in Chrome DevTools (Performance) or speedscope. The command leaves
// a request in <data>/run; the station, which watches that directory, captures at most one profile at a time, writes it
// beside the request (0600, latest only) and says where in an answer. A concurrent second request is refused at once.
//
// Like `ops/heap.ts`, watcher event names are not trusted (macOS FSEvents coalesces write+rename): any event in
// <data>/run makes the station look for a request, and the command touches its request until it is claimed while
// waiting for the answer.
import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { Session, type Profiler } from "node:inspector/promises";
import { join } from "node:path";
import { positionals, writePrivateSoon } from "./files.ts";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";

const REQUEST = "cpu-profile.request";
const ANSWER = "cpu-profile.answer";
const PROFILE = /^cpu-.*\.cpuprofile$/;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export const DEFAULT_CPU_PROFILE_SECONDS = 30;
export const MIN_CPU_PROFILE_SECONDS = 1;
export const MAX_CPU_PROFILE_SECONDS = 300;
export const CPU_PROFILE_ALREADY_RUNNING = "a cpu profile is already running";
/// Extra time the CLI waits beyond the requested capture duration for claim, stop, and disk write.
const WAIT_SLACK_MS = 30_000;
/// How often the command looks for its answer, and touches its request while it is not claimed.
const LOOK_MS = 250;

export type CpuProfileAnswer =
  | { path: string; bytes: number; ms: number; seconds: number; samples: number }
  | { error: string };

export type CpuProfileSession = {
  connect(): void;
  post(method: "Profiler.enable"): Promise<void>;
  post(method: "Profiler.start"): Promise<void>;
  post(method: "Profiler.stop"): Promise<{ profile: Profiler.Profile }>;
  disconnect(): void;
};

export type CpuProfileOptions = {
  openWatch?: (dir: string, listener: () => void) => FSWatcher;
  /// Waits `ms` or until `signal` aborts; returns `true` when completed, `false` when aborted.
  wait?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
  createSession?: () => CpuProfileSession;
};

const runDir = (data: string) => join(data, "run");

const answerFile = (dir: string, id: string | null) =>
  join(dir, id !== null ? `${ANSWER}.${id}` : ANSWER);

/// Parses the optional `[seconds]` positional argument for `stillfail cpu-profile [seconds]`.
/// Returns `null` on invalid arguments (caller prints usage and exits 2).
export function parseCpuProfileSeconds(args: readonly string[], valued: readonly string[]): number | null {
  const [, raw, extra] = positionals([...args], [...valued]);
  if (extra !== undefined) return null;
  if (raw === undefined) return DEFAULT_CPU_PROFILE_SECONDS;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < MIN_CPU_PROFILE_SECONDS || n > MAX_CPU_PROFILE_SECONDS) return null;
  return n;
}

function parseRequest(raw: string): { seconds: number; id: string | null } {
  const trimmed = raw.trim();
  if (trimmed === "") return { seconds: DEFAULT_CPU_PROFILE_SECONDS, id: null };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    let candidate: unknown;
    let id: string | null = null;
    if (typeof parsed === "number") {
      candidate = parsed;
    } else if (parsed !== null && typeof parsed === "object") {
      const obj = parsed as { seconds?: unknown; id?: unknown };
      candidate = obj.seconds;
      if (typeof obj.id === "string" && REQUEST_ID.test(obj.id)) id = obj.id;
    }
    const seconds =
      typeof candidate === "number" && Number.isFinite(candidate)
        ? Math.min(MAX_CPU_PROFILE_SECONDS, Math.max(MIN_CPU_PROFILE_SECONDS, Math.round(candidate)))
        : DEFAULT_CPU_PROFILE_SECONDS;
    return { seconds, id };
  } catch {
    return { seconds: DEFAULT_CPU_PROFILE_SECONDS, id: null };
  }
}

function defaultWaitForCapture(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      cancel();
      resolve(false);
    };
    const cancel = wall.after(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function captureCpuProfile(
  durationMs: number,
  signal: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<boolean>,
  createSession: () => CpuProfileSession,
): Promise<Profiler.Profile> {
  if (signal.aborted) throw new Error("station stopping");
  const session = createSession();
  session.connect();
  let started = false;
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.start");
    started = true;
    const completed = await wait(durationMs, signal);
    const { profile } = await session.post("Profiler.stop");
    started = false;
    if (!completed) throw new Error("station stopping");
    return profile;
  } finally {
    if (started) {
      await session.post("Profiler.stop").catch(() => {});
    }
    try {
      session.disconnect();
    } catch {}
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/// Captures a V8 CPU profile each time one is asked for, as long as the station runs; returns a stop callback.
/// Only one profile runs at a time: any request arriving while a capture is already active is claimed and refused
/// immediately (`CPU_PROFILE_ALREADY_RUNNING`) without disturbing the active capture. Calling the returned stop
/// callback aborts any in-flight capture cleanly and closes the watcher and inspector session.
export function answerCpuProfileRequests(data: string, opts: CpuProfileOptions = {}): () => void {
  const openWatch =
    opts.openWatch ?? ((d: string, listener: () => void) => watch(d, { persistent: false }, listener));
  const wait = opts.wait ?? defaultWaitForCapture;
  const now = opts.now ?? wall.now;
  const createSession = opts.createSession ?? (() => new Session() as unknown as CpuProfileSession);
  const dir = runDir(data);
  const stopController = new AbortController();
  let stopped = false;
  let watcher: FSWatcher | null = null;
  let claimSeq = 0;
  let scanning: Promise<void> = Promise.resolve();
  let scanQueued = false;
  let activeCapture: Promise<void> | null = null;

  const writeAnswer = (id: string | null, answer: CpuProfileAnswer) =>
    writePrivateSoon(answerFile(dir, id), JSON.stringify(answer)).catch((error) =>
      log.warn("cpu-profile", "cpu profile's answer not written", { error: (error as Error).message }),
    );

  const runCapture = async (seconds: number, id: string | null): Promise<void> => {
    const filename = `cpu-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.cpuprofile`;
    const path = join(dir, filename);
    const started = now();
    let answer: CpuProfileAnswer;
    try {
      const profile = await captureCpuProfile(seconds * 1000, stopController.signal, wait, createSession);
      await writePrivateSoon(path, JSON.stringify(profile));
      for (const name of await readdir(dir)) {
        if (PROFILE.test(name) && name !== filename) await rm(join(dir, name), { force: true });
      }
      const samples = Array.isArray(profile.samples) ? profile.samples.length : 0;
      answer = { path, bytes: (await stat(path)).size, ms: Math.max(0, now() - started), seconds, samples };
      log.info("cpu-profile", "cpu profile written", answer);
    } catch (error) {
      await rm(path, { force: true }).catch(() => {});
      answer = { error: (error as Error).message };
      log.warn("cpu-profile", "cpu profile not written", answer);
    }
    await writeAnswer(id, answer);
  };

  const claimOne = async (): Promise<boolean> => {
    // Claimed by renaming it: two station processes (a handover) see it, one takes it.
    const claimed = join(dir, `${REQUEST}.${process.pid}.${++claimSeq}`);
    try {
      await rename(join(dir, REQUEST), claimed);
    } catch {
      return false;
    }
    const body = await readFile(claimed, "utf8").catch(() => "");
    await rm(claimed, { force: true }).catch(() => {});
    const { seconds, id } = parseRequest(body);
    if (stopped) {
      await writeAnswer(id, { error: "station stopping" });
      return false;
    }
    if (activeCapture !== null) {
      const answer: CpuProfileAnswer = { error: CPU_PROFILE_ALREADY_RUNNING };
      log.warn("cpu-profile", "cpu profile refused: already running", { seconds });
      await writeAnswer(id, answer);
      return true;
    }
    const task = runCapture(seconds, id).finally(() => {
      if (activeCapture === task) activeCapture = null;
      look();
    });
    activeCapture = task;
    return true;
  };

  const look = () => {
    if (stopped || scanQueued) return;
    scanQueued = true;
    scanning = scanning.then(async () => {
      scanQueued = false;
      if (stopped) return;
      if (await claimOne()) look();
    });
  };

  const notWatching = (error: unknown) =>
    log.warn("cpu-profile", "not watching for cpu profile requests", { error: String(error) });
  // Whatever goes wrong here is told, never thrown: an unhandled rejection would end the station (`fs.watch` throws
  // EMFILE at once when Linux's inotify instances run out).
  void mkdir(dir, { recursive: true })
    .then(() => {
      if (stopped) return;
      try {
        const w = openWatch(dir, look);
        watcher = w;
        w.on("error", (error) => {
          notWatching(error);
          if (watcher === w) watcher = null;
          w.close();
        });
      } catch (error) {
        // Not watched: a request is still taken when the station starts, and the command's touches are not seen.
        notWatching(error);
      }
      // One asked for while no station ran.
      look();
    })
    .catch(notWatching);
  return () => {
    stopped = true;
    stopController.abort();
    watcher?.close();
    watcher = null;
  };
}

/// `stillfail-station cpu-profile [seconds]`: asks the running station for a V8 CPU profile and waits for its answer.
export async function cpuProfileCommand(
  data: string,
  seconds = DEFAULT_CPU_PROFILE_SECONDS,
  opts: {
    waitMs?: number;
    json?: boolean;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    requestId?: string;
  } = {},
): Promise<number> {
  const waitMs = opts.waitMs ?? seconds * 1000 + WAIT_SLACK_MS;
  const now = opts.now ?? wall.now;
  const sleep = opts.sleep ?? wall.sleep;
  const id = opts.requestId ?? `${process.pid}-${randomUUID().slice(0, 8)}`;
  const dir = runDir(data);
  const request = join(dir, REQUEST);
  const answerPath = answerFile(dir, id);
  await rm(answerPath, { force: true });
  // Single request path: if two CLIs fire in the same millisecond before the station renames the first request away,
  // the second write overwrites the first and the overwritten CLI times out instead of seeing `already running`.
  await writePrivateSoon(request, JSON.stringify({ pid: process.pid, seconds, id }));
  let answer: CpuProfileAnswer | null = null;
  for (const until = now() + waitMs; now() < until; ) {
    const said = await readFile(answerPath, "utf8").catch(() => null);
    if (said !== null) {
      answer = JSON.parse(said) as CpuProfileAnswer;
      break;
    }
    // Not taken yet: told again (a station whose watcher missed it, or started after it); taken, it is gone.
    const stamp = new Date(now());
    await utimes(request, stamp, stamp).catch(() => {});
    await sleep(LOOK_MS);
  }
  await rm(answerPath, { force: true });
  if (answer === null) {
    await rm(request, { force: true });
    console.error("the station did not answer: is it running on this data directory?");
    return 1;
  }
  if ("error" in answer) {
    console.error(`the station could not write a cpu profile: ${answer.error}`);
    return 1;
  }
  if (opts.json) {
    console.log(JSON.stringify(answer));
  } else {
    console.log(`${answer.path} (${formatSize(answer.bytes)}, ${answer.samples} samples, ${answer.ms} ms)`);
  }
  return 0;
}
