// Workspace file helpers for automatic cleanup of archived sessions.
import { execFile } from "node:child_process";
import { access, constants, lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, normalize, sep } from "node:path";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { fileName, samePath, segments, within } from "../ops/paths.ts";
import { MbProcess, readerBinary } from "../read/mb-reader.ts";
import { type TelemetryEngine, readerTelemetry } from "../read/reader-telemetry.ts";

/// Path::starts_with: `path` is `dir` or under it.
export { within };

/// Where a session's own directory is: the one its workspace is in when the station made it (sessions/…/workspace),
/// else none (a workspace that is a person's project is not the station's to measure or clean). Its paths followed off
/// the main thread (the synchronous one of before is the tests', test/footprint-reference.ts `roomOf`).
export async function roomOfSoon(dataDir: string, workspace: string): Promise<string | null> {
  const real = (path: string) => realpath(path).catch(() => null);
  const sessions = await real(join(dataDir, "sessions"));
  if (sessions === null) return null;
  return roomIn(sessions, (await real(workspace)) ?? (fileName(workspace) === "workspace" ? beside(await real(dirname(workspace))) : null));
}

/// A workspace not there (yet, or any more) as it would be in its directory `parent` (followed), if that is there.
export const beside = (parent: string | null) => (parent === null ? null : join(parent, "workspace"));

/// Where a session's runtime keeps its own temporary files (agents/runtime.ts `tmpDir`): `tmp/` in its room, beside its
/// workspace, so they are counted as the session's and let go with it (cold.ts).
export const sessionTmpDir = (workspace: string) => join(dirname(workspace), "tmp");

/// The room of the workspace at `path` (followed) under the station's sessions directory (followed).
export function roomIn(sessions: string, path: string | null): string | null {
  if (path === null || !within(path, sessions) || samePath(path, sessions)) return null;
  // Only the station layout sessions/<connect>/<session>/workspace, never an arbitrary nested project.
  const relative = segments(path.slice(sessions.length)).filter((p) => p !== "");
  if (relative.length !== 3 || fileName(path) !== "workspace") return null;
  return dirname(path);
}

/// What deciding whether a directory is rebuildable asks of the disk: whether a file (or anything) is there, whether a
/// directory is, a file's first bytes (null: none). Asked off the main thread's loop (`rebuildableSoon`), or at once by
/// the tests' references (test/footprint-reference.ts `rebuildableKind`).
export type Probe = { there: string } | { dir: string } | { head: string };
export type Answer = boolean | string | null;
/// How a directory is known to be made again: by its name (and a file beside it), as since the start, or by what is in
/// it or near it (`found`), which inside a checkout counts only where git ignores it (`safeToRemove`; the gathering, as git lists a checkout).
export type Rebuilt = "named" | "found";
/// How far up a MoonBit manifest is looked for above a `_build` (to the checkout's top, never past it).
const MANIFEST_UP = 8;
/// What Cargo writes in its target directory's CACHEDIR.TAG (the standard's signature, then its own line).
export const CARGO_TAG = ["Signature: 8a477f597d28d172789f06886806bc55", "# This file is a cache directory tag created by cargo."];

/// Whether the head of a `pyvenv.cfg` carries PEP 405's `home = <path>` entry (split at `\r?\n`, ASCII spaces/tabs
/// trimmed around `=`): a bare `pyvenv.cfg` without a non-empty `home` value is not a Python virtual environment.
export function pyvenvSaid(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    if (line.slice(0, eq).replace(/^[ \t]+|[ \t]+$/g, "") !== "home") continue;
    if (line.slice(eq + 1).replace(/^[ \t]+|[ \t]+$/g, "").length > 0) return true;
  }
  return false;
}

export function* decide(dir: string): Generator<Probe, Rebuilt | null, Answer> {
  const name = fileName(dir);
  if (name === null) return null;
  const parent = dirname(dir);
  const beside = function* (...files: string[]): Generator<Probe, boolean, Answer> {
    for (const f of files) if ((yield { there: join(parent, f) }) === true) return true;
    return false;
  };
  switch (name) {
    case "node_modules":
    case ".next":
    case ".turbo":
    case "__pycache__":
      return "named";
    case "target":
      if (yield* beside("Cargo.toml")) return "named";
      break;
    case ".gradle":
      if (yield* beside("settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts")) return "named";
      break;
    case "build":
      if (yield* beside("build.gradle", "build.gradle.kts")) return "named";
      break;
    // Elixir's (beside mix.exs) and MoonBit's (`moon` builds into the module's or the work's `_build`, its packages in
    // `.mooncakes`).
    case "_build":
      if ((yield* beside("mix.exs")) || (yield* moonAbove(parent))) return "found";
      break;
    case "deps":
      if (yield* beside("mix.exs")) return "found";
      break;
    case ".mooncakes":
      if (yield* beside("moon.mod.json", "moon.mod", "moon.work")) return "found";
      break;
  }
  // Of any name: Xcode's derived data (its products and intermediates), a Cargo target directory elsewhere
  // (CARGO_TARGET_DIR, --target-dir), and a Python virtual environment (PEP 405 `pyvenv.cfg` with `home = ...`,
  // plus standard `bin`/`Scripts` and `lib`/`Lib` directories).
  if ((yield { dir: join(dir, "Build", "Products") }) === true && (yield { dir: join(dir, "Build", "Intermediates.noindex") }) === true) return "found";
  const tag = yield { head: join(dir, "CACHEDIR.TAG") };
  if (typeof tag === "string" && CARGO_TAG.every((line) => tag.split(/\r?\n/).includes(line))) {
    if ((yield { there: join(dir, ".rustc_info.json") }) === true) return "found";
    for (const profile of ["debug", "release"]) for (const own of ["deps", ".fingerprint"]) if ((yield { dir: join(dir, profile, own) }) === true) return "found";
  }
  const pyvenv = yield { head: join(dir, "pyvenv.cfg") };
  if (
    typeof pyvenv === "string" &&
    pyvenvSaid(pyvenv) &&
    ((yield { dir: join(dir, "bin") }) === true || (yield { dir: join(dir, "Scripts") }) === true) &&
    ((yield { dir: join(dir, "lib") }) === true || (yield { dir: join(dir, "Lib") }) === true)
  ) {
    return "found";
  }
  return null;
}

/// Whether a MoonBit manifest (moon.mod.json, moon.mod, moon.work, moon.pkg.json, moon.pkg) is in `from` or above it
/// within its checkout (up to the directory with `.git`, at most MANIFEST_UP up); outside a checkout only in `from`
/// itself.
function* moonAbove(from: string): Generator<Probe, boolean, Answer> {
  let found = false;
  for (let p = from, i = 0; i < MANIFEST_UP; i++) {
    for (const m of ["moon.mod.json", "moon.mod", "moon.work", "moon.pkg.json", "moon.pkg"]) {
      if ((yield { there: join(p, m) }) !== true) continue;
      if (p === from) return true;
      found = true;
    }
    if ((yield { there: join(p, ".git") }) === true) return found;
    const up = dirname(p);
    if (up === p) break;
    p = up;
  }
  return false;
}

/// The first bytes of a file a probe reads (a CACHEDIR.TAG is a few lines).
export const HEAD_BYTES = 512;
/// How a probe opens a file to read its head: without blocking, so a FIFO with no writer (or a device) opens at once
/// and is refused as not a regular file by its descriptor's stat, never waited on.
export const HEAD_OPEN = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);

const answerSoon = async (p: Probe): Promise<Answer> => {
  try {
    if ("there" in p) return await access(p.there).then(() => true, () => false);
    if ("dir" in p) return (await stat(p.dir)).isDirectory();
    const f = await open(p.head, HEAD_OPEN);
    try {
      if (!(await f.stat()).isFile()) return null;
      const buf = Buffer.alloc(HEAD_BYTES);
      return buf.subarray(0, (await f.read(buf, 0, HEAD_BYTES, 0)).bytesRead).toString("utf8");
    } finally {
      await f.close();
    }
  } catch {
    return "head" in p ? null : false;
  }
};

/// How a directory is one a build or an install makes again (null: it is not): node_modules, a Cargo target, a Gradle
/// build and its cache, Next's and Turbo's caches, Python's bytecode by name; Elixir's and MoonBit's builds and
/// dependencies, Xcode's derived data, a Cargo target and a Python virtual environment of any name by what is in or
/// beside them (`found`). Never by a bare name alone: what it is, is seen. Its looks at the disk off the thread (the
/// synchronous one of before, and the gathering's by the listings, are the tests' references:
/// test/footprint-reference.ts).
export async function rebuildableSoon(dir: string): Promise<Rebuilt | null> {
  const g = decide(dir);
  for (let r = g.next(); ; ) {
    if (r.done) return r.value;
    r = g.next(await answerSoon(r.value));
  }
}

/// Even a generated-looking directory may contain tracked source. If Git cannot inspect a repository, keep it. One known
/// by what is in it (`found`) goes, inside a checkout, only where git ignores it: a project may name its own directory
/// so. Standalone generated directories (e.g. a screenshot script's node_modules) do not need a Git repository.
export async function safeToRemove(path: string): Promise<boolean> {
  const isDir = await lstat(path).then((s) => s.isDirectory(), () => false);
  const kind = isDir ? await rebuildableSoon(path) : null;
  if (kind === null) return false;
  const parent = dirname(path);
  let inRepo = false;
  for (let p = parent; ; p = dirname(p)) {
    if (await access(join(p, ".git")).then(() => true, () => false)) {
      inRepo = true;
      break;
    }
    if (dirname(p) === p) break;
  }
  if (!inRepo) return true;
  const git = (args: string[]) => new Promise<{ ok: boolean; out: number }>((resolve) => {
    execFile("git", ["-C", parent, ...args], { encoding: "buffer" }, (error, stdout) => resolve({ ok: error === null, out: stdout.length }));
  });
  const tracked = await git(["ls-files", "--", basename(path)]);
  if (!tracked.ok || tracked.out > 0) return false;
  return kind === "named" || (await git(["check-ignore", "-q", "--", `${basename(path)}/`])).ok;
}

/// A chat's own directory (its session's workspace and what is beside it).
export type Room = {
  bytes: number;
  /// What can be made again, in it: directories and their sizes.
  rebuild: [string, number][];
  complete?: boolean;
  reason?: string;
};

export const rebuildBytes = (room: Room) => room.rebuild.reduce((sum, [, b]) => sum + b, 0);

/// How far a measure goes: the most entries it visits and how long it takes, shared by every walk in it (those of the
/// rebuildable directories, `.git` and `uploads` too).
export type MeasureBudget = { maxEntries?: number; maxDurationMs?: number };
/// A workspace's size for its soft limit (measuredUpTo): enough for a warning, never minutes of the disk.
export const MEASURE_UP_TO: Required<MeasureBudget> = { maxEntries: 100_000, maxDurationMs: 15_000 };
/// A room measured for its cleanup (measureRoom, measured): what it finds past this is left for the next time.
export const MEASURE_ROOM: Required<MeasureBudget> = { maxEntries: 500_000, maxDurationMs: 60_000 };

/// What a measure found: its bytes, whether it reached everything (`reason`: why not, the walk's limit that cut it:
/// entries, duration, depth), what it found to make again (with `finding`); `enough`: it stopped as it counted past
/// `stopAfter`.
type Measured = { bytes: number; complete: boolean; reason?: string; rebuild?: [string, number][]; enough?: true };
type Ask = { finding: boolean; strict: boolean; stopAfter?: number };

type ParsedMeasure =
  | { ok: true; value: Measured }
  | { ok: false; error: Error; protocolError: boolean };

function parseMeasureMessage(raw: unknown): ParsedMeasure {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: new Error("the measure's program returned a malformed response"), protocolError: true };
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.error === "string") {
    return {
      ok: false,
      error: Object.assign(new Error(m.error), typeof m.code === "string" ? { code: m.code } : {}),
      protocolError: false,
    };
  }
  if (typeof m.size !== "number" || !Number.isFinite(m.size) || typeof m.complete !== "boolean") {
    return { ok: false, error: new Error("the measure's program returned a malformed response"), protocolError: true };
  }
  const value: Measured = { bytes: m.size, complete: m.complete };
  if (typeof m.reason === "string") value.reason = m.reason;
  if (m.enough === true) value.enough = true;
  if (m.rebuild !== undefined) {
    if (!Array.isArray(m.rebuild)) {
      return { ok: false, error: new Error("the measure's program returned a malformed rebuild list"), protocolError: true };
    }
    const rebuild: [string, number][] = [];
    for (const item of m.rebuild) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || typeof item[1] !== "number" || !Number.isFinite(item[1])) {
        return { ok: false, error: new Error("the measure's program returned a malformed rebuild list"), protocolError: true };
      }
      rebuild.push([item[0], item[1]]);
    }
    value.rebuild = rebuild;
  }
  return { ok: true, value };
}

/// How long an idle `--builder footprint --keep-open` process is kept before being let go.
export const FOOTPRINT_IDLE_MS = 30_000;

type Worker = {
  child: MbProcess;
  binary: string;
  exited: boolean;
  closed: Promise<void>;
};

type IdleWorker = {
  worker: Worker;
  cancelTimer: () => void;
  detach: () => void;
};

type ActiveHandle = {
  worker: Worker;
  abort: (reason: Error) => void;
};

/// Reuses at most one idle background `--builder footprint --keep-open` worker across sequential measures
/// (e.g. `WorkspaceReader` rounds and `ColdRooms` upkeep), avoiding repeated `posix_spawn` overhead on the
/// station's main thread while keeping every concurrent or aborted measure strictly isolated to one child.
export class FootprintProgram {
  readonly #binary: (() => string) | null;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #idleMs: number;
  readonly #maxLineBytes: number | undefined;
  #idle: IdleWorker | null = null;
  readonly #active = new Set<ActiveHandle>();
  readonly #liveWorkers = new Set<Worker>();
  #closed = false;
  /// How many `--builder footprint` processes this instance has spawned (tests/benchmarks).
  started = 0;

  constructor(options: {
    binary?: string | (() => string);
    after?: (ms: number, f: () => void) => () => void;
    idleMs?: number;
    maxLineBytes?: number;
  } = {}) {
    this.#binary = typeof options.binary === "string"
      ? () => options.binary as string
      : (options.binary ?? null);
    this.#after = options.after ?? wall.after;
    this.#idleMs = options.idleMs ?? FOOTPRINT_IDLE_MS;
    this.#maxLineBytes = options.maxLineBytes;
  }

  /// Whether any footprint worker (active or idle) is currently running.
  get running(): boolean {
    return this.#idle !== null || this.#active.size > 0;
  }

  /// Whether an idle worker is parked waiting for the next measure.
  get hasIdle(): boolean {
    return this.#idle !== null;
  }

  #resolveBinary(): string {
    return this.#binary !== null ? this.#binary() : readerBinary();
  }

  #spawn(binary: string, engine: TelemetryEngine | undefined): Worker {
    this.started++;
    const child = new MbProcess(
      binary,
      ["--builder", "footprint", "--sep", sep, "--keep-open"],
      { background: true, engine, jsonLinesOnly: true, maxLineBytes: this.#maxLineBytes },
    );
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
    const worker: Worker = { child, binary, exited: false, closed };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      worker.exited = true;
      this.#liveWorkers.delete(worker);
      resolveClosed();
    };
    this.#liveWorkers.add(worker);
    // Keep a process-lifetime 'error' sink so async spawn failures (e.g. ENOENT racing with abort/close)
    // can never surface as an uncaught Node EventEmitter 'error' crash after per-request listeners detach,
    // and settle `closed` when the child never spawned (pid === null, where Node may never emit 'close').
    child.on("error", () => {
      if (child.pid === null) finish();
    });
    child.once("exit", finish);
    return worker;
  }

  #takeIdle(binary: string): Worker | null {
    const entry = this.#idle;
    if (entry === null) return null;
    this.#idle = null;
    entry.cancelTimer();
    entry.detach();
    if (entry.worker.exited) return null;
    if (entry.worker.binary !== binary) {
      entry.worker.child.ref(true);
      void entry.worker.child.terminate();
      return null;
    }
    entry.worker.child.ref(true);
    return entry.worker;
  }

  #parkIdle(worker: Worker): void {
    if (this.#closed || worker.exited || this.#idle !== null) {
      worker.child.kill();
      return;
    }
    const { child } = worker;
    const drop = () => {
      if (this.#idle?.worker !== worker) return;
      const entry = this.#idle;
      this.#idle = null;
      entry.cancelTimer();
      entry.detach();
    };
    const onUnexpectedOutput = () => {
      if (this.#idle?.worker !== worker) return;
      drop();
      child.kill();
    };
    const onExit = () => drop();
    const onError = () => drop();
    const detach = () => {
      child.off("message", onUnexpectedOutput);
      child.off("malformed", onUnexpectedOutput);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.on("message", onUnexpectedOutput);
    child.on("malformed", onUnexpectedOutput);
    child.on("exit", onExit);
    child.on("error", onError);
    child.ref(false);
    // timer: a deadline (an idle footprint program let go)
    const cancelTimer = this.#after(this.#idleMs, () => {
      if (this.#idle?.worker === worker) this.#letGoIdle();
    });
    this.#idle = { worker, cancelTimer, detach };
  }

  #letGoIdle(): number {
    const entry = this.#idle;
    if (entry === null) return 0;
    this.#idle = null;
    entry.cancelTimer();
    entry.detach();
    if (entry.worker.exited) return 0;
    // (waited for by the process as it ends: not left behind it)
    entry.worker.child.ref(true);
    void entry.worker.child.terminate();
    return 1;
  }

  /// Lets go of any idle worker at once: 1 if one was parked, else 0.
  trimIdle(): number {
    if (this.#closed) return 0;
    return this.#letGoIdle();
  }

  /// Stops idle and active workers and waits until every worker spawned by this program has finished closing.
  async close(): Promise<void> {
    this.#closed = true;
    this.#letGoIdle();
    const stopErr = new Error("station stopping");
    for (const handle of [...this.#active]) handle.abort(stopErr);
    const pending = [...this.#liveWorkers];
    for (const worker of pending) {
      if (!worker.exited) worker.child.ref(true);
    }
    if (pending.length > 0) await Promise.all(pending.map((w) => w.closed));
  }

  measure(
    path: string,
    ask: Ask,
    budget: MeasureBudget,
    signal?: AbortSignal,
    engine?: TelemetryEngine,
  ): Promise<Measured> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#closed) return Promise.reject(new Error("station stopping"));
    const binary = this.#resolveBinary();
    return this.#run(binary, path, ask, budget, signal, engine, true, wall.now());
  }

  #run(
    binary: string,
    path: string,
    ask: Ask,
    budget: MeasureBudget,
    signal: AbortSignal | undefined,
    engine: TelemetryEngine | undefined,
    allowReuse: boolean,
    logicalStartedAt: number,
  ): Promise<Measured> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#closed) return Promise.reject(new Error("station stopping"));

    const reusedWorker = allowReuse ? this.#takeIdle(binary) : null;
    const reused = reusedWorker !== null;
    const worker = reusedWorker ?? this.#spawn(binary, engine);
    const p = worker.child;

    return new Promise<Measured>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onSignalAbort);
        p.off("message", onMessage);
        p.off("malformed", onMalformed);
        p.off("error", onError);
        p.off("exit", onExit);
        this.#active.delete(handle);
      };
      const killAndSettle = (reason: unknown, recordFail: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        p.kill();
        if (recordFail) readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
        reject(reason);
      };
      const onSignalAbort = () => killAndSettle(signal!.reason, false);
      const handle: ActiveHandle = {
        worker,
        abort: (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          void p.terminate();
          reject(err);
        },
      };
      const onMessage = (raw: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        const parsed = parseMeasureMessage(raw);
        readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, parsed.ok);
        if (parsed.ok) {
          this.#parkIdle(worker);
          resolve(parsed.value);
        } else {
          if (parsed.protocolError) p.kill();
          else this.#parkIdle(worker);
          reject(parsed.error);
        }
      };
      const onMalformed = (err: Error) => killAndSettle(err, true);
      const failOrRetry = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (reused && !signal?.aborted && !this.#closed) {
          // A parked worker may have exited just before reuse (e.g. OS kill or one-shot binary);
          // retry once on a fresh process because footprint reads are strictly idempotent.
          this.#run(binary, path, ask, budget, signal, engine, false, logicalStartedAt).then(resolve, reject);
          return;
        }
        readerTelemetry.recordCall(p.engine, p.mode, wall.now() - logicalStartedAt, false);
        reject(error);
      };
      const onError = (e: Error) => failOrRetry(e);
      const onExit = (code: number) => failOrRetry(new Error(`the measure's program ended saying nothing (${code})`));

      this.#active.add(handle);
      signal?.addEventListener("abort", onSignalAbort, { once: true });
      p.on("message", onMessage);
      p.on("malformed", onMalformed);
      p.on("error", onError);
      p.on("exit", onExit);
      try {
        p.postMessage({
          path, base: normalize(path), ...ask,
          maxEntries: budget.maxEntries ?? MEASURE_ROOM.maxEntries, maxDurationMs: Math.max(0, budget.maxDurationMs ?? MEASURE_ROOM.maxDurationMs),
        });
      } catch (error) {
        killAndSettle(error, true);
      }
    });
  }
}

let shared: FootprintProgram | null = null;
let beforeExitHooked = false;

/// The shared `--builder footprint --keep-open` worker manager, created at its first measure.
/// On `beforeExit`, any parked idle worker is cleanly terminated so short-lived CLI runs and test files exit promptly.
export function footprintProgram(): FootprintProgram {
  if (shared === null) {
    shared = new FootprintProgram();
    if (!beforeExitHooked) {
      beforeExitHooked = true;
      process.on("beforeExit", () => void shared?.trimIdle());
    }
  }
  return shared;
}

/// The shared footprint worker manager, if one has been created (used by memory trim and shutdown).
export function peekFootprintProgram(): FootprintProgram | null {
  return shared;
}

/// Stops the shared footprint worker (if created) and resets the singleton so subsequent tests/stations start clean.
export async function closeFootprintProgram(): Promise<void> {
  const current = shared;
  if (current === null) return;
  shared = null;
  await current.close();
}

/// The size of `path` and everything under it, on its file system, by `--builder footprint --keep-open` under the
/// system's background priority (reusing one idle worker across sequential measures; concurrent measures run on
/// separate children and `signal` kills only that call's child immediately), so none of the walk's entries are the
/// station's thread's or its heap's: links not followed (a link counted as itself), another file system mounted in it
/// not gone into, at most 32 deep, each file once however many names it has, within `budget` (the walks of what it
/// finds sharing it). With `finding`, directories that can be made again are listed (each counted whole, not looked
/// into further for more); never in a `.git` or `uploads`. `strict`: an error of the file system but a path gone fails
/// it (else what cannot be read is passed over). `signal` ends the process at once and fails the measure with its
/// reason. There is no walk in TypeScript to fall back to: the one it replaced is station/test/footprint-reference.ts,
/// which station/test/mb-footprint.test.ts holds the program to.
function measure(
  path: string,
  ask: Ask,
  budget: MeasureBudget,
  signal?: AbortSignal,
): Promise<Measured> {
  return footprintProgram().measure(path, ask, budget, signal);
}

/// Measures one chat's directory again (after something in it was cleaned).
export async function measureRoom(
  dir: string,
  budget: MeasureBudget = MEASURE_ROOM,
): Promise<Room> {
  const { bytes, rebuild, complete, reason } = await measure(dir, { finding: true, strict: false }, budget);
  return { bytes, rebuild: rebuild ?? [], complete, ...(reason !== undefined ? { reason } : {}) };
}

/// The size of a path, each file once.
export const measured = async (
  path: string,
  signal?: AbortSignal,
  budget: MeasureBudget = MEASURE_ROOM,
) => (await measure(path, { finding: false, strict: false }, budget, signal)).bytes;

/// Count the whole path when it fits; once it exceeds `limit`, return a lower bound without traversing the rest. A
/// workspace too large or too slow to walk within `budget` (MEASURE_UP_TO) is a lower bound too, `truncated`.
export async function measuredUpTo(
  path: string,
  limit: number,
  signal?: AbortSignal,
  budget: MeasureBudget = MEASURE_UP_TO,
  strict = true,
): Promise<{ bytes: number; complete: boolean; truncated?: true }> {
  const got = await measure(path, { finding: false, strict, stopAfter: limit }, budget, signal);
  if (got.enough) return { bytes: got.bytes, complete: false };
  if (got.complete) return { bytes: got.bytes, complete: true };
  log.info("workspace-size", "workspace walk cut short", { path, bytes: got.bytes, reason: got.reason });
  return { bytes: got.bytes, complete: false, truncated: true };
}
