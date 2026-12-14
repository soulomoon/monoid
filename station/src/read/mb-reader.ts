// The station's reader (pion/station, `stillfail-pion`): a process of its own, asked and answering a line of JSON each
// way on its stdin and stdout. The pool (read/pool.ts) gives it every read and the store's checkpoints (`--data`); with
// `--builder` it is a builder of old state, asked by read/requested-builder.ts or, for a backfill the station drives
// itself, through `MbBackfill`. It is built for every system a station runs on, so there is no reader or builder in
// TypeScript to fall back to: those it replaced are the tests' only (test/reference-worker.ts, test/workers/).
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { access as accessAsync, stat as statAsync } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { wall } from "../ops/fibers.ts";
import type { Lang } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { isBackgroundWrapperExecFailure, isBackgroundWrapperStderrLine, platform } from "../platform/index.ts";
import { giveBackfill, takeBackfill } from "../store/backfill.ts";
import { type TelemetryEngine, classifyProgram, readerTelemetry } from "./reader-telemetry.ts";

/// A read asked of a reader (reader_data `answer`).
/// `names`, `processes`, `clientKeys`: what Node keeps of the station, given whole; `<field>Delta` what changed of it since
/// it was last given this reader (`[key, value]` set, `[key, null]` gone); neither: the reader reads it as it holds it
/// (pool.ts `give`, stillfail-pion `ReaderState::learn_known`).
export type Ask = {
  id: number; op: string; args: any; lang: Lang;
  names?: [string, string][]; processes?: [string, string][]; clientKeys?: [string, string][];
  namesDelta?: [string, string | null][]; processesDelta?: [string, string | null][]; clientKeysDelta?: [string, string | null][];
  catalog?: Record<string, unknown>;
};
/// A read's answer. `body`: the text as its bytes, as the program gives it (`Said`).
export type Answer = { id: number; text?: string; body?: Buffer; status?: number; error?: string; errorCode?: unknown; prepareUpJobs?: string; prepareWorkspaceUpJobs?: boolean; etag?: string; sql?: string; readerUs?: unknown; readerCpuUs?: unknown; attachUs?: unknown };
/// Said once, as a reader is ready: how long it took from its first line (its code read in) to its store opened.
export type Ready = { ready: { loadedMs: number; openedMs: number; slowUs?: unknown } };

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false; // sync: startup/explicit binary resolution, cached on success
    if (platform.os !== "windows") accessSync(path, constants.X_OK); // sync: startup/explicit binary resolution, cached on success
    return true;
  } catch {
    return false;
  }
}

async function isExecutableFileAsync(path: string): Promise<boolean> {
  try {
    if (!(await statAsync(path)).isFile()) return false;
    if (platform.os !== "windows") await accessAsync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const foundPionBinary = new Map<string, string | null>();
/// Cooldown before re-checking disk when non-explicit `pionBinary()` lookup missed (avoids repeated `statSync`
/// on hot paths while still discovering binaries installed or built while the station is running).
const PION_BINARY_MISS_COOLDOWN_MS = 30_000;
let pionBinaryMissUntil = 0;

export function invalidatePionBinaryCache(): void {
  foundPionBinary.clear();
  pionBinaryMissUntil = 0;
  foundStationPionBinary.clear();
  stationPionBinaryMissUntil = 0;
}

/// The reader/builder binary (`stillfail-pion`):
/// 1. Explicit `STILLFAIL_PION_READER` env override (resolved via `path.resolve`; if set and non-empty,
///    only that path is accepted and its lookup result — found or missing — is cached by resolved path)
/// 2. Bundled beside the station's code (`stillfail-pion` / `stillfail-pion.exe`)
/// 3. Checkout dev build (`pion/station/_build/stillfail-pion-<host>`)
export function pionBinary(): string | null {
  const explicitRaw = process.env.STILLFAIL_PION_READER?.trim();
  if (explicitRaw !== undefined && explicitRaw !== "") {
    const resolved = resolve(explicitRaw);
    const cacheKey = `explicit:${resolved}`;
    const had = foundPionBinary.get(cacheKey);
    if (had !== undefined && had !== null) return had;
    if (!isExecutableFile(resolved)) return null;
    foundPionBinary.set(cacheKey, resolved);
    return resolved;
  }
  const had = foundPionBinary.get("");
  if (had !== undefined && had !== null) return had;
  if (had === null && wall.now() < pionBinaryMissUntil) return null;
  const hostBuild = import.meta.url.endsWith(".ts") && platform.buildOs !== null
    ? fileURLToPath(new URL(`../../../pion/station/_build/${platform.exe(`stillfail-pion-${platform.buildOs}-${process.arch}`)}`, import.meta.url))
    : undefined;
  const candidates = [
    fileURLToPath(new URL(`./${platform.exe("stillfail-pion")}`, import.meta.url)),
    fileURLToPath(new URL(`./${platform.exe("stillfail-station-pion")}`, import.meta.url)),
    hostBuild,
  ];
  const found = candidates.find((p) => p !== undefined && p !== "" && isExecutableFile(p)) ?? null;
  foundPionBinary.set("", found);
  pionBinaryMissUntil = found === null ? wall.now() + PION_BINARY_MISS_COOLDOWN_MS : 0;
  return found;
}

const foundStationPionBinary = new Map<string, string | null>();
let stationPionBinaryMissUntil = 0;

/// The Pion station binary (`stillfail-station-pion`), shipped beside `stillfail-pion` in every station bundle
/// and reused by the Node station for `stillfail-station-pion agy-upstream-proxy` (zero JS duplicate):
/// 1. Explicit `STILLFAIL_STATION_PION` env override
/// 2. Bundled beside the station's code (`stillfail-station-pion` / `stillfail-station-pion.exe`)
/// 3. Checkout dev build (`pion/station-host/_build/stillfail-station-pion-<host>`)
export function stationPionBinary(): string | null {
  const explicitRaw = (process.env.STILLFAIL_STATION_PION?.trim() || process.env.STILLFAIL_MB_STATION_BIN?.trim()) ?? "";
  if (explicitRaw !== "") {
    const resolved = resolve(explicitRaw);
    const cacheKey = `explicit:${resolved}`;
    const had = foundStationPionBinary.get(cacheKey);
    if (had !== undefined && had !== null) return had;
    if (!isExecutableFile(resolved)) return null;
    foundStationPionBinary.set(cacheKey, resolved);
    return resolved;
  }
  const had = foundStationPionBinary.get("");
  if (had !== undefined && had !== null) return had;
  if (had === null && wall.now() < stationPionBinaryMissUntil) return null;
  const hostBuild = import.meta.url.endsWith(".ts") && platform.buildOs !== null
    ? fileURLToPath(new URL(`../../../pion/station-host/_build/${platform.exe(`stillfail-station-pion-${platform.buildOs}-${process.arch}`)}`, import.meta.url))
    : undefined;
  const candidates = [
    fileURLToPath(new URL(`./${platform.exe("stillfail-station-pion")}`, import.meta.url)),
    hostBuild,
  ];
  const found = candidates.find((p) => p !== undefined && p !== "" && isExecutableFile(p)) ?? null;
  foundStationPionBinary.set("", found);
  stationPionBinaryMissUntil = found === null ? wall.now() + PION_BINARY_MISS_COOLDOWN_MS : 0;
  return found;
}

/// Async equivalent of `stationPionBinary()` for runtime paths (such as session opening) that must never perform
/// synchronous filesystem I/O on the main thread. Shares the same lookup cache.
export async function findStationPionBinary(): Promise<string | null> {
  const explicitRaw = (process.env.STILLFAIL_STATION_PION?.trim() || process.env.STILLFAIL_MB_STATION_BIN?.trim()) ?? "";
  if (explicitRaw !== "") {
    const resolved = resolve(explicitRaw);
    const cacheKey = `explicit:${resolved}`;
    const had = foundStationPionBinary.get(cacheKey);
    if (had !== undefined && had !== null) return had;
    if (!(await isExecutableFileAsync(resolved))) return null;
    foundStationPionBinary.set(cacheKey, resolved);
    return resolved;
  }
  const had = foundStationPionBinary.get("");
  if (had !== undefined && had !== null) return had;
  if (had === null && wall.now() < stationPionBinaryMissUntil) return null;
  const hostBuild = import.meta.url.endsWith(".ts") && platform.buildOs !== null
    ? fileURLToPath(new URL(`../../../pion/station-host/_build/${platform.exe(`stillfail-station-pion-${platform.buildOs}-${process.arch}`)}`, import.meta.url))
    : undefined;
  const candidates = [
    fileURLToPath(new URL(`./${platform.exe("stillfail-station-pion")}`, import.meta.url)),
    hostBuild,
  ];
  let found: string | null = null;
  for (const p of candidates) {
    if (p !== undefined && p !== "" && (await isExecutableFileAsync(p))) {
      found = p;
      break;
    }
  }
  foundStationPionBinary.set("", found);
  stationPionBinaryMissUntil = found === null ? wall.now() + PION_BINARY_MISS_COOLDOWN_MS : 0;
  return found;
}

/// The program, which every station has (`pionBinary`), or `binary` where the caller names one; where it is not built (a
/// checkout that has not), what needs it fails saying so.
export function readerBinary(binary?: string | null): string {
  if (binary != null) return binary;
  const found = pionBinary();
  if (found === null) throw new Error("the station's reader (stillfail-pion) is not built here (pion/station/scripts/build.sh, or STILLFAIL_PION_READER)");
  return found;
}

/// Clear cached binary lookups (tests only).
export function resetReaderSelectionStateForTest(): void {
  invalidatePionBinaryCache();
}

/// Shared options for background and on-demand reader builders.
export type BackfillOptions = {
  previousGone?: Promise<void>;
  priority?: SharedArrayBuffer;
};

/// What the pool asks of a reader: the program's process, or what a test gives in its place (test/reference.ts).
export interface ReaderLike {
  on(event: "message", f: (answer: Answer | Ready) => void): this;
  on(event: "error", f: (error: Error) => void): this;
  on(event: "exit", f: (code: number) => void): this;
  postMessage(ask: Ask): void;
  terminate(): Promise<number>;
  getHeapStatistics(): Promise<{ used_heap_size: number }>;
}

/// What a program says on its stdout: a line of JSON at a time, each told whole as it ends; a line that says `bytes` has
/// that many bytes after it, its body, told with it as `body` as they are (the reader's answer: stillfail-pion `say_answer`),
/// never decoded or unescaped here. A line is ended by its `\n` alone (readline also took U+2028 and U+2029 for ends).
export type SaidOptions = {
  /// Strict JSON-line mode: never interpret `{ bytes: N }` as a binary-body frame header, reject empty or
  /// non-JSON lines, and optionally cap line length via `maxLineBytes` (calling `onMalformed` instead of skipping).
  jsonLinesOnly?: boolean;
  maxLineBytes?: number;
  onMalformed?: (error: Error) => void;
};

export class Said {
  #carry: Buffer[] = [];
  #size = 0;
  /// The head waiting for its body, and how many bytes of it are still to come.
  #head: Record<string, unknown> | null = null;
  #wanted = 0;
  readonly #tell: (said: unknown) => void;
  readonly #jsonLinesOnly: boolean;
  readonly #maxLineBytes: number;
  readonly #onMalformed: ((error: Error) => void) | undefined;
  #broken = false;
  constructor(tell: (said: unknown) => void, options: SaidOptions = {}) {
    this.#tell = tell;
    this.#jsonLinesOnly = options.jsonLinesOnly === true;
    this.#maxLineBytes = options.maxLineBytes ?? Infinity;
    this.#onMalformed = options.onMalformed;
  }

  #failMalformed(message: string) {
    this.#broken = true;
    this.#carry = [];
    this.#size = 0;
    this.#head = null;
    this.#wanted = 0;
    this.#onMalformed?.(new Error(message));
  }

  push(bytes: Buffer) {
    if (this.#broken) return;
    let at = 0;
    while (at < bytes.length) {
      if (this.#head !== null) {
        const take = Math.min(this.#wanted - this.#size, bytes.length - at);
        this.#carry.push(bytes.subarray(at, at + take));
        this.#size += take;
        at += take;
        if (this.#size < this.#wanted) return;
        const head = this.#head;
        const body = this.#carry.length === 1 ? this.#carry[0]! : Buffer.concat(this.#carry, this.#size);
        this.#head = null;
        this.#carry = [];
        this.#size = 0;
        this.#tell({ ...head, body });
        continue;
      }
      const end = bytes.indexOf(10, at);
      if (end < 0) {
        const chunkLen = bytes.length - at;
        if (this.#jsonLinesOnly && this.#size + chunkLen > this.#maxLineBytes) {
          this.#failMalformed(`a reader program emitted a line exceeding ${this.#maxLineBytes} bytes`);
          return;
        }
        this.#carry.push(bytes.subarray(at));
        this.#size += chunkLen;
        return;
      }
      const partLen = end - at;
      if (this.#jsonLinesOnly && this.#size + partLen > this.#maxLineBytes) {
        this.#failMalformed(`the measure's program emitted a line exceeding ${this.#maxLineBytes} bytes`);
        return;
      }
      this.#carry.push(bytes.subarray(at, end));
      const line = (this.#carry.length === 1 ? this.#carry[0]! : Buffer.concat(this.#carry)).toString();
      this.#carry = [];
      this.#size = 0;
      at = end + 1;
      if (line === "") {
        if (this.#jsonLinesOnly) {
          this.#failMalformed("a reader program returned an empty line");
          return;
        }
        continue;
      }
      let head: unknown;
      try { head = JSON.parse(line); }
      catch {
        log.warn("readers", "a reader program said what is not JSON", { line: line.slice(0, 200) });
        if (this.#jsonLinesOnly) {
          this.#failMalformed("a reader program returned non-JSON output");
          return;
        }
        continue;
      }
      if (!this.#jsonLinesOnly) {
        const wanted = (head as { bytes?: unknown } | null)?.bytes;
        if (typeof wanted === "number" && Number.isInteger(wanted) && wanted >= 0) {
          const { bytes: _, ...rest } = head as Record<string, unknown>;
          this.#head = rest;
          this.#wanted = wanted;
          if (wanted === 0) {
            this.#head = null;
            this.#tell({ ...rest, body: Buffer.alloc(0) });
          }
          continue;
        }
      }
      this.#tell(head);
    }
  }
}

/// Non-interactive builders that never acquire SQLite write locks on `stillfail.db` (`replica-export`, `footprint`):
/// safe under `platform.backgrounded` (`taskpolicy -b` = `PRIO_DARWIN_BG` + `IOPOL_THROTTLE` on macOS, `ionice` + `nice`
/// on Linux) so their disk scans yield to foreground work without write-lock priority inversion.
const BACKGROUND_BUILDERS = new Set(["replica-export", "footprint"]);

/// Non-interactive background builders that acquire `BEGIN IMMEDIATE` write locks on `stillfail.db` (`MbBackfill` and
/// `usage-counter`): yield CPU via `platform.lowered(..., 10)` (`nice -n 10`) instead of `platform.backgrounded`.
/// Under macOS `taskpolicy -b` (`PRIO_DARWIN_BG` + `IOPOL_THROTTLE`), a process holding SQLite's cross-process WAL
/// write lock has no kernel priority inheritance and can stall hundreds of times slower under heavy load, blocking
/// foreground main-thread writes until `database is locked`.
const LOWERED_BUILDERS = new Set(["usage-cache", "usage-counter", "usage-retire", "session-backfill", "post-blocks", "session-counts", "signin-save"]);

/// CPU nice step used for SQLite-writing background builders (`platform.lowered`).
export const BUILDER_NICE = 10;

/// Whether the program with `args` is disk-background work by default: a builder of BACKGROUND_BUILDERS
/// (`--builder <kind>`). The readers that answer devices as they ask (`--data`, `--serve`, `--sessions`) are not.
export function backgroundByDefault(args: readonly string[]): boolean {
  const at = args.indexOf("--builder");
  return at >= 0 && BACKGROUND_BUILDERS.has(args[at + 1] ?? "");
}

/// Whether the program with `args` is a SQLite-writing background builder by default: a builder of LOWERED_BUILDERS
/// (`--builder <kind>`), run with lowered CPU priority (`nice`) without `PRIO_DARWIN_BG` / `IOPOL_THROTTLE`.
export function loweredByDefault(args: readonly string[]): boolean {
  const at = args.indexOf("--builder");
  return at >= 0 && LOWERED_BUILDERS.has(args[at + 1] ?? "");
}

/// What is spawned for the program `binary` with `args`:
/// - `platform.backgrounded` when `options.background === true` or `backgroundByDefault(args)` (unless opted out);
/// - `platform.lowered(..., BUILDER_NICE)` when `options.lowered === true` or `loweredByDefault(args)` (unless opted out);
/// - `[binary, args]` otherwise.
export function mbSpawned(binary: string, args: string[], options: { background?: boolean; lowered?: boolean } = {}): [string, string[]] {
  if (options.background === true) return platform.backgrounded(binary, args);
  if (options.lowered === true) return platform.lowered(binary, args, BUILDER_NICE);
  if (options.background === false) return [binary, args];
  if (backgroundByDefault(args)) return platform.backgrounded(binary, args);
  if (options.lowered !== false && loweredByDefault(args)) return platform.lowered(binary, args, BUILDER_NICE);
  return [binary, args];
}

/// The most of what is written to a program's stdin that it has not read yet, which Node keeps: a program that stopped
/// reading (stuck in a query, hung) past it is ended, its users told by its exit (a reader started again, a read
/// failed), not let grow the station's memory with every ask given it meanwhile. The program's own queue of stdin is
/// bounded too (stillfail-pion STDIN_MOST): past it the rest waits in the pipe, then here.
export const STDIN_MOST = 64 * 1024 * 1024;
/// Unread past this, it is said once (and not ended): from then to STDIN_MOST, what it read of what it was given tells
/// whether it stopped reading (next to nothing) or is given more than it reads.
export const STDIN_BEHIND = 8 * 1024 * 1024;

/// A program's process that runs, as the station's watch over its own memory counts them (ops/self-memory.ts).
export type LiveProgram = { pid: number; binary: string; args: readonly string[]; background: boolean; startedAt: number; engine?: TelemetryEngine; mode?: string };

/// The program's process, a line of JSON each way: told its lines as "message"s, its end as "exit".
export class MbProcess extends EventEmitter {
  /// Every program's process this station runs, until its end.
  static readonly #live = new Map<MbProcess, LiveProgram>();
  /// Those running now, by their pids, arguments and since when.
  static live(): ReadonlyArray<LiveProgram> { return [...MbProcess.#live.values()]; }

  readonly engine: TelemetryEngine;
  readonly mode: string;
  readonly #child: ChildProcess;

  get pid(): number | null {
    return this.#child.pid ?? null;
  }
  readonly #args: readonly string[];
  readonly #stdinMost: number;
  readonly #wrapped: boolean;
  #spawned = false;
  #pendingWrappedSpawn = false;
  #pendingStderrCount = 0;
  #sawStdout = false;
  readonly #wrapperStderr: string[] = [];
  #exited = false;
  #stalled = false;
  #intentionalStop = false;
  /// All written to its stdin, and where it stood when it was last found behind (STDIN_BEHIND, `postLine`).
  #written = 0;
  #behind: { at: number; written: number; unread: number } | null = null;

  #commitWrappedSpawn(): void {
    if (!this.#pendingWrappedSpawn) return;
    this.#pendingWrappedSpawn = false;
    this.#wrapperStderr.length = 0;
    readerTelemetry.recordSpawn(this.engine, this.mode);
    for (let i = 0; i < this.#pendingStderrCount; i++) {
      readerTelemetry.recordStderr(this.engine, this.mode);
    }
    this.#pendingStderrCount = 0;
  }

  /// `options.background`: whether it runs as the system's background work (mbSpawned), else as its args say;
  /// `stdinMost`: STDIN_MOST but in tests; `engine`/`mode`: explicit telemetry identity when known at spawn;
  /// `jsonLinesOnly`/`maxLineBytes`: strict bounded JSON-line mode emitting `"malformed"` instead of skipping bad lines
  /// or interpreting `{ bytes: N }` as a binary-body frame header.
  constructor(
    binary: string,
    args: string[],
    options: { background?: boolean; lowered?: boolean; stdinMost?: number; engine?: TelemetryEngine; mode?: string; jsonLinesOnly?: boolean; maxLineBytes?: number } = {},
  ) {
    super();
    const identity = classifyProgram(binary, args);
    this.engine = options.engine ?? identity.engine;
    this.mode = options.mode ?? identity.mode;
    const background = options.background === true || options.lowered === true
      || (options.background !== false && (backgroundByDefault(args) || (options.lowered !== false && loweredByDefault(args))));
    const [command, given] = mbSpawned(binary, args, { background: options.background, lowered: options.lowered });
    this.#wrapped = command !== binary;
    this.#args = args;
    this.#stdinMost = options.stdinMost ?? STDIN_MOST;
    this.#child = spawn(command, given, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    // Its failure to start (ENFILE, EMFILE, ENOENT) is told on the next tick, with no pid and none of its streams: heard
    // before anything here could throw, else told to none and the station's process ends (D80).
    this.#child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "EACCES") {
        invalidatePionBinaryCache();
      }
      if (this.#child.pid === undefined) MbProcess.#live.delete(this);
      this.emit("error", error);
    });
    // Its end once its output is read whole (`close`: after `exit` and its streams' ends): what it said last, then that it
    // ended. On `exit` a line it wrote just before could still be on its way, its answer taken for none.
    this.#child.on("close", (code, signal) => {
      this.#exited = true;
      MbProcess.#live.delete(this);
      if (
        this.#spawned &&
        this.#wrapped &&
        this.#pendingWrappedSpawn &&
        !this.#sawStdout &&
        !this.#intentionalStop &&
        isBackgroundWrapperExecFailure(command, code, signal, this.#wrapperStderr)
      ) {
        invalidatePionBinaryCache();
        this.#pendingWrappedSpawn = false;
        this.#pendingStderrCount = 0;
        this.#wrapperStderr.length = 0;
      } else {
        if (this.#wrapped && (code === 127 || code === 126 || code === 66)) {
          invalidatePionBinaryCache();
        }
        this.#commitWrappedSpawn();
        if (this.#spawned && !this.#intentionalStop && !this.#stalled && (code !== 0 || signal !== null)) {
          readerTelemetry.recordUnexpectedExit(this.engine, this.mode);
        }
      }
      this.emit("exit", code ?? (signal !== null ? 1 : 0));
    });
    this.#child.once("spawn", () => {
      this.#spawned = true;
      if (this.#wrapped) {
        this.#pendingWrappedSpawn = true;
      } else {
        readerTelemetry.recordSpawn(this.engine, this.mode);
      }
    });
    if (this.#child.pid !== undefined) MbProcess.#live.set(this, { pid: this.#child.pid, binary, args, background, startedAt: wall.now(), engine: this.engine, mode: this.mode });
    const said = new Said(
      (answer) => this.emit("message", answer),
      options.jsonLinesOnly
        ? { jsonLinesOnly: true, maxLineBytes: options.maxLineBytes, onMalformed: (err) => this.emit("malformed", err) }
        : undefined,
    );
    this.#child.stdout?.on("data", (bytes: Buffer) => {
      if (bytes.length > 0 && !this.#sawStdout) {
        this.#sawStdout = true;
        this.#wrapperStderr.length = 0;
        this.#commitWrappedSpawn();
      }
      said.push(bytes);
    });
    if (this.#child.stderr) createInterface({ input: this.#child.stderr }).on("line", (line) => {
      if (this.#wrapped && this.#pendingWrappedSpawn && !this.#sawStdout && isBackgroundWrapperStderrLine(command, line)) {
        this.#pendingStderrCount++;
        if (this.#wrapperStderr.length < 8) this.#wrapperStderr.push(line);
      } else {
        this.#commitWrappedSpawn();
        readerTelemetry.recordStderr(this.engine, this.mode);
      }
      log.warn("readers", "a reader program said", { line, engine: this.engine, mode: this.mode });
    });
    // (a failed write is the process gone, told by its exit)
    this.#child.stdin?.on("error", () => {});
    // All it was given read, with nothing written meanwhile: no longer behind (else the next time it is would be told
    // from where it stood before).
    this.#child.stdin?.on("drain", () => void (this.#behind = null));
  }

  /// (a bigint said as its digits)
  /// One that has left more than its `stdinMost` unread is ended (STDIN_MOST), what is posted after dropped.
  postMessage(message: unknown) {
    if (this.#stalled || this.#exited) return;
    this.postLine(JSON.stringify(message, (_, v) => typeof v === "bigint" ? v.toString() : v));
  }

  /// Write an already-serialized JSON line to stdin, sharing `postMessage`'s backpressure and `SIGKILL` guard.
  postLine(line: string) {
    if (this.#stalled || this.#exited) return;
    // (none: it never started, its end told on the next tick)
    const stdin = this.#child.stdin;
    if (!stdin) return;
    stdin.write(`${line}\n`);
    this.#written += line.length + 1;
    const unread = stdin.writableLength;
    if (unread > STDIN_BEHIND && this.#behind === null) {
      this.#behind = { at: wall.now(), written: this.#written, unread };
      log.warn("readers", "a reader program is behind what it is asked", { engine: this.engine, mode: this.mode, args: this.#args.slice(0, 6), pid: this.#child.pid ?? null, unreadBytes: unread });
    } else if (unread <= STDIN_BEHIND / 2) this.#behind = null;
    if (unread <= this.#stdinMost) return;
    this.#stalled = true;
    readerTelemetry.recordStall(this.engine, this.mode);
    // Since it was found behind: how long, and what it read of what it was given (next to nothing, it stopped reading).
    const behind = this.#behind;
    const since = behind === null ? {} : { behindMs: wall.now() - behind.at, readBytes: this.#written - behind.written - (unread - behind.unread) };
    log.error("readers", "a reader program stopped reading what it is asked; ending it", { engine: this.engine, mode: this.mode, args: this.#args.slice(0, 6), pid: this.#child.pid ?? null, unreadBytes: unread, ...since });
    this.#child.kill("SIGKILL");
  }

  /// Whether the station's process waits on it to end: not for one that lives as long as what uses it, while that has
  /// nothing asked of it.
  ref(on: boolean) {
    if (on) this.#child.ref();
    else this.#child.unref();
    for (const stream of [this.#child.stdin, this.#child.stdout, this.#child.stderr]) {
      const s = stream as unknown as { ref?(): void; unref?(): void } | null;
      if (on) s?.ref?.();
      else s?.unref?.();
    }
  }

  /// Ends it now, not waiting for its end (the station's process is ending).
  kill() {
    this.#intentionalStop = true;
    this.ref(false);
    if (!this.#exited) this.#child.kill("SIGKILL");
  }

  terminate(): Promise<number> {
    this.#intentionalStop = true;
    if (this.#exited) return Promise.resolve(this.#child.exitCode ?? 1);
    this.ref(true);
    return new Promise((resolve) => {
      this.#child.once("close", (code) => {
        this.ref(false);
        resolve(code ?? 1);
      });
      this.#child.kill();
    });
  }

  /// No JS heap: the memory log counts V8's; its resident memory is counted from MbProcess.live (ops/self-memory.ts).
  getHeapStatistics(): Promise<{ used_heap_size: number }> {
    return Promise.resolve({ used_heap_size: 0 });
  }
}

/// The reader, started on the station's data directory `data`.
/// Captures the one-shot `ready` handshake at spawn so both `ReaderPool` and direct callers (`OwnReader`) record
/// cold-start latency without double-counting.
export class MbReader extends MbProcess implements ReaderLike {
  constructor(binary: string, data: string, options?: { engine?: TelemetryEngine }) {
    super(binary, ["--data", data, "--sep", sep], options);
    const startedAt = wall.now();
    let readyRecorded = false;
    this.on("message", (msg: unknown) => {
      if (readyRecorded || msg === null || typeof msg !== "object" || !("ready" in msg)) return;
      readyRecorded = true;
      const ready = (msg as { ready?: unknown }).ready;
      const r = ready !== null && typeof ready === "object" ? (ready as Record<string, unknown>) : null;
      const loadedMs = typeof r?.loadedMs === "number" && Number.isFinite(r.loadedMs) ? r.loadedMs : undefined;
      const openedMs = typeof r?.openedMs === "number" && Number.isFinite(r.openedMs) ? r.openedMs : undefined;
      readerTelemetry.recordReady(this.engine, this.mode, wall.now() - startedAt, loadedMs, openedMs);
    });
  }
  override postMessage(ask: Ask) { super.postMessage(ask); }
}

/// What stands for a reader's backfill in the permit: never a thread's.
let nextOwner = 0x60000000;

/// A backfill the station drives itself, by the builder `args`: each message asks for a batch, answered
/// `{done, error?}` (`threadId`: its owner in the permit, which its user releases on its exit). It knows nothing of the backfill permit,
/// which this takes for each batch and gives back when it is answered; a batch the permit is not had for, and one that
/// did not finish everything, are answered after a pause (`pauseMs`).
export class MbBackfill extends EventEmitter {
  readonly threadId = nextOwner++;
  #process: MbProcess | null = null;
  readonly #args: string[];
  readonly #priority: Int32Array | null;
  readonly #pauseMs: number;
  #holding = false;
  #exited = false;
  #askedAt = 0;
  #pendingMessages: unknown[] = [];
  /// Finding the station's program, the process not started yet.
  #starting = false;

  /// `binary`: the program, or none for the station's (`readerBinary`), found as the backfill starts: one not built here
  /// is told as its `error` and `exit`, never thrown at its maker.
  constructor(binary: string | undefined, args: string[], priority: SharedArrayBuffer | undefined, pauseMs: number) {
    super();
    this.#args = args;
    this.#priority = priority instanceof SharedArrayBuffer ? new Int32Array(priority) : null;
    this.#pauseMs = pauseMs;
    if (binary !== undefined) {
      this.#spawn(binary);
      return;
    }
    this.#starting = true;
    Promise.resolve().then(() => readerBinary()).then((found) => {
      this.#starting = false;
      if (this.#exited) return;
      this.#spawn(found);
      const queued = this.#pendingMessages.splice(0);
      for (const msg of queued) this.#process?.postMessage(msg);
    }).catch((error: unknown) => {
      this.#starting = false;
      if (this.#exited) return;
      this.#pendingMessages.length = 0;
      this.#give();
      this.#exited = true;
      // (started, and what was asked of it meanwhile could not be posted: ended with it, never left running)
      if (this.#process !== null) {
        const proc = this.#process;
        this.#process = null;
        proc.kill();
      }
      const err = error instanceof Error ? error : new Error(String(error));
      if (this.listenerCount("error") > 0) this.emit("error", err);
      else log.warn("readers", "backfill process failed to start", { args: this.#args.slice(0, 2), error: err.message });
      this.emit("exit", 1);
    });
  }

  #spawn(binary: string) {
    // Backfills write to `stillfail.db` under `BEGIN IMMEDIATE` and hold the backfill permit: lower CPU priority
    // (`nice -n 10`) without macOS `PRIO_DARWIN_BG` / `IOPOL_THROTTLE` so they never invert SQLite write locks.
    const proc = new MbProcess(binary, this.#args, { lowered: true });
    this.#process = proc;
    proc.on("message", (result: { done: boolean; error?: string }) => {
      if (this.#askedAt > 0) {
        readerTelemetry.recordCall(proc.engine, proc.mode, wall.now() - this.#askedAt, !result.error);
        this.#askedAt = 0;
      }
      this.#give();
      if (!result.done && !result.error) this.#later(result);
      else this.emit("message", result);
    });
    proc.on("error", (error) => {
      if (this.listenerCount("error") > 0) this.emit("error", error);
      else log.warn("readers", "backfill process error", { engine: proc.engine, mode: proc.mode, error: error.message });
    });
    proc.on("exit", (code) => {
      if (this.#askedAt > 0) {
        readerTelemetry.recordCall(proc.engine, proc.mode, wall.now() - this.#askedAt, false);
        this.#askedAt = 0;
      }
      this.#give();
      if (this.#exited) return;
      this.#exited = true;
      this.emit("exit", code);
    });
  }

  #give() {
    if (this.#holding) { this.#holding = false; giveBackfill(this.#priority, this.threadId); }
  }

  #later(result: { done: boolean }) {
    wall.after(this.#pauseMs, () => { if (!this.#exited) this.emit("message", result); });
  }

  postMessage(message: unknown) {
    // (one ended gives back nothing it took after: its end, which gives it back, is behind it)
    if (this.#exited) return;
    if (!takeBackfill(this.#priority, this.threadId)) return void this.#later({ done: false });
    this.#holding = true;
    this.#askedAt = wall.now();
    if (this.#process === null) {
      this.#pendingMessages.push(message);
      return;
    }
    this.#process.postMessage(message);
  }

  /// (a process keeps the station's event loop no more than the backfill it is)
  unref() {}

  kill(): void {
    if (this.#starting) {
      this.#starting = false;
      this.#exited = true;
      this.#pendingMessages.length = 0;
      this.#give();
      this.emit("exit", 0);
      return;
    }
    this.#process?.kill();
  }

  terminate(): Promise<number> {
    if (this.#starting) {
      this.#starting = false;
      this.#exited = true;
      this.#pendingMessages.length = 0;
      this.#give();
      this.emit("exit", 0);
      return Promise.resolve(0);
    }
    return this.#process !== null ? this.#process.terminate() : Promise.resolve(0);
  }
}
