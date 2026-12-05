// The station's one program for its sessions (`stillfail-pion --sessions`, pion/station/packages/reader_sessions):
// the agents' output read (`mb-agents.ts` `AgentsHost`) and the sessions' actors (`sessions/mb-actor.ts`
// `ActorsProgram`) in one process, so what the one says the other can take in itself.
// Each part uses it (`use`) and lets it go (`release`); it ends once none uses it.
// What it says goes to the part it is of: the actors' lines say where the program stands (`active`), the
// agents' never.
import { sep } from "node:path";
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { MbProcess, pionBinary, readerBinary } from "../read/mb-reader.ts";
import { type TelemetryEngine, readerTelemetry } from "../read/reader-telemetry.ts";

type Json = any;

export type ProgramUser = {
  /// What the program said of this part.
  said(said: Json): void;
  /// The program ended (`code`), not asked to.
  exited(code: number): void;
  /// Of the actors (their lines), or of the agents.
  actors: boolean;
};

export type SessionsProgramOptions = {
  readonly binary?: string | null;
};

export type SessionsSpawnEvent = {
  readonly binary: string;
  readonly argv: readonly string[];
  readonly pid: number | null;
  readonly engine: TelemetryEngine;
  readonly ready: boolean;
};

type SessionsSpawnObserver = (event: SessionsSpawnEvent) => void;

let spawnObserverForTest: SessionsSpawnObserver | null = null;
/// Process-wide monotonic ID for `AgentsHost` sessions/replays/freezes: never resets across
/// `AgentsHost` instances sharing a `SessionsProgram` OR across `SessionsProgram` restarts
/// while live `HostedProcess` instances re-attach with their original `p.n`.
let nextSharedAgentId = 0;

/// Test-only spawn/ready observer for verifying exact `(binary, argv, pid, engine, ready)`.
export function setSessionsSpawnObserverForTest(observer: SessionsSpawnObserver | null): void {
  spawnObserverForTest = observer;
}

/// Whether the sessions program is here: an explicit binary, or the station's reader (`stillfail-pion`).
export function sessionsBinaryAvailable(_data?: string, options?: SessionsProgramOptions): boolean {
  if (options?.binary != null) return true;
  return pionBinary() !== null;
}

export class SessionsProgram {
  readonly #data: string;
  readonly #args: string[];
  #proc: MbProcess | null = null;
  readonly #users = new Set<ProgramUser>();
  readonly #held = new Set<ProgramUser>();
  #ended = false;
  #readyRecorded = false;

  /// Monotonic module-level agent/replay/freeze ID so neither multiple `AgentsHost` instances
  /// sharing a `SessionsProgram` nor a `SessionsProgram` restart while live sessions re-attach
  /// with their original `p.n` can ever collide.
  nextAgentId(): number {
    return ++nextSharedAgentId;
  }

  private constructor(data: string, binary: string, engine: TelemetryEngine) {
    this.#data = data;
    this.#args = ["--sessions", "1", "--data", data, "--sep", sep];
    this.#spawn(binary, engine);
  }

  #spawn(binary: string, engine: TelemetryEngine) {
    const startedAt = wall.now();
    const proc = new MbProcess(binary, this.#args, { engine, mode: "sessions" });
    this.#proc = proc;
    // (held on to by the station's process only while a part of it has something going: `hold`)
    proc.ref(this.#held.size > 0);
    spawnObserverForTest?.({
      binary,
      argv: this.#args,
      pid: proc.pid,
      engine: proc.engine,
      ready: false,
    });
    // One not started (ENFILE, EMFILE) or gone is told here, its end then by "exit": unheard, it ends the station (D80).
    proc.on("error", (error: Error) => log.warn("agents", "the sessions program failed", { error: error.message }));
    proc.on("message", (said: Json) => {
      if (said?.ready === true) {
        if (!this.#readyRecorded) {
          this.#readyRecorded = true;
          readerTelemetry.recordReady(proc.engine, proc.mode, wall.now() - startedAt);
          spawnObserverForTest?.({
            binary,
            argv: this.#args,
            pid: proc.pid,
            engine: proc.engine,
            ready: true,
          });
        }
        return;
      }
      const actors = said !== null && typeof said === "object" && "active" in said;
      for (const user of this.#users) if (user.actors === actors) user.said(said);
    });
    proc.on("exit", (code: number) => {
      const asked = this.#ended;
      this.#end();
      if (!asked) for (const user of [...this.#users]) user.exited(code);
    });
  }

  static readonly #shared = new Map<string, SessionsProgram>();

  /// The program of `data`'s sessions, where a binary is built (null: none here); started for its first user.
  /// `actors`: for a hub's actors, which one program holds one hub's of: a hub there while another's still runs
  /// (a test's station taken up in the same process) has one of its own.
  static of(data: string, actors = false, options?: SessionsProgramOptions): SessionsProgram | null {
    if (!sessionsBinaryAvailable(data, options)) return null;

    const existing = SessionsProgram.#shared.get(data);
    if (
      options === undefined &&
      existing !== undefined &&
      !existing.#ended &&
      !(actors && [...existing.#users].some((u) => u.actors))
    ) {
      return existing;
    }

    const selected = readerBinary(options?.binary);
    const make = () => new SessionsProgram(data, selected, "pion");

    if (options !== undefined) {
      return make();
    }
    if (existing !== undefined && !existing.#ended && actors && [...existing.#users].some((u) => u.actors)) {
      return make();
    }
    const program = make();
    SessionsProgram.#shared.set(data, program);
    return program;
  }

  use(user: ProgramUser) {
    this.#users.add(user);
  }

  /// `user` lets it go: it ends once none uses it.
  async release(user: ProgramUser) {
    this.#users.delete(user);
    this.hold(user, false);
    if (this.#users.size > 0 || this.#ended) return;
    this.#end();
    if (this.#proc !== null) {
      await this.#proc.terminate();
    }
  }

  post(message: Json) {
    if (this.#ended) return;
    this.#proc?.postMessage(message);
  }

  /// Whether the station's process waits on it for `user`: while one of its parts has something going.
  hold(user: ProgramUser, on: boolean) {
    const was = this.#held.size > 0;
    if (on) this.#held.add(user);
    else this.#held.delete(user);
    const now = this.#held.size > 0;
    if (now !== was && !this.#ended && this.#proc !== null) this.#proc.ref(now);
  }

  /// Ends it at once (the station's process ends).
  kill() {
    this.#proc?.kill();
  }

  get ended() {
    return this.#ended;
  }

  #end() {
    if (this.#ended) return;
    this.#ended = true;
    if (SessionsProgram.#shared.get(this.#data) === this) SessionsProgram.#shared.delete(this.#data);
  }
}
