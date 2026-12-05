import { log } from "../ops/log.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { giveBackfill, releaseStoppedBackfill, takeBackfill } from "../store/backfill.ts";
import { outflowChatScopes } from "../store/outflow-index.ts";
import type { InWorkspace } from "../store/rows.ts";
import { type BackfillOptions, MbProcess, readerBinary } from "./mb-reader.ts";
import { readerTelemetry } from "./reader-telemetry.ts";

type Waiter = { resolve: () => void; reject: (error: Error) => void; done: () => void };
const IDLE_MS = 5_000;
/// The pause after a batch that did not finish, for the station's other work.
const PAUSE_MS = 20;
/// What stands for the reader's builder in the backfill permit: never a thread's.
let nextOwner = 0x50000000;

/// Work only while a program is waiting. Concurrent requests share each scope's bounded work. By the reader's builder
/// (stillfail-pion; `binary`: the program, a test's own where it gives one), the pool taking the backfill
/// permit for it around each batch (read/requested-builder.ts does the same).
export class OutflowChatIndex {
  #worker: MbProcess | null = null;
  readonly #mb: string | undefined;
  #owner = 0;
  #holding = false;
  #current: string | null = null;
  #waiting = new Map<string, Set<Waiter>>();
  #closed = false;
  #previousReady = false;
  #previousWaiting = false;
  #retry: (() => void) | null = null;
  #idle: (() => void) | null = null;
  #retryMs = 250;
  #askedAt = 0;
  readonly #timers = new Fibers("outflow chat index");
  readonly #path: string;
  readonly #options: BackfillOptions;

  constructor(path: string, options: BackfillOptions = {}, binary?: string) {
    this.#path = path;
    this.#options = options;
    this.#mb = binary;
  }

  #priority(): Int32Array | null {
    return this.#options.priority instanceof SharedArrayBuffer ? new Int32Array(this.#options.priority) : null;
  }

  ready(viewer: InWorkspace, signal?: AbortSignal): Promise<void> {
    return Promise.all(outflowChatScopes(viewer).map((scope) => this.#readyScope(scope, signal))).then(() => {});
  }

  #readyScope(scope: string, signal?: AbortSignal): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("station stopping"));
    if (signal?.aborted) return Promise.reject(new Error("read cancelled"));
    return new Promise((resolve, reject) => {
      let group = this.#waiting.get(scope);
      if (!group) { group = new Set(); this.#waiting.set(scope, group); }
      const waiters = group;
      const abort = () => { waiter.done(); reject(new Error("read cancelled")); this.#pump(); };
      const waiter: Waiter = { resolve, reject, done: () => {
        signal?.removeEventListener("abort", abort);
        waiters.delete(waiter);
        if (waiters.size === 0 && this.#waiting.get(scope) === waiters) this.#waiting.delete(scope);
      } };
      waiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      this.#pump();
    });
  }

  #fail(error: Error): void {
    for (const waiters of [...this.#waiting.values()]) for (const waiter of [...waiters]) { waiter.done(); waiter.reject(error); }
  }

  #pump(): void {
    if (this.#closed || this.#current !== null || this.#retry !== null) return;
    if (this.#waiting.size === 0) {
      if (this.#worker !== null && this.#idle === null) {
        const worker = this.#worker;
        this.#idle = this.#timers.after(IDLE_MS, () => {
          this.#idle = null;
          if (this.#worker === worker && this.#current === null && this.#waiting.size === 0) {
            this.#worker = null;
            void worker.terminate();
          }
        });
      }
      return;
    }
    if (this.#idle !== null) { this.#idle(); this.#idle = null; }
    if (!this.#previousReady) {
      if (this.#previousWaiting) return;
      this.#previousWaiting = true;
      void (this.#options.previousGone ?? Promise.resolve()).then(() => {
        this.#previousReady = true; this.#previousWaiting = false; this.#pump();
      }, (error) => { this.#previousWaiting = false; this.#fail(error instanceof Error ? error : new Error(String(error))); });
      return;
    }
    if (this.#worker === null) {
      try {
        this.#attachWorker(readerBinary(this.#mb));
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        log.warn("outflow", "the chat order builder could not start", { mode: "outflow-chats", error: err.message });
        this.#fail(err);
        return;
      }
    }
    try {
      this.#dispatchNext();
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.#current = null;
      this.#askedAt = 0;
      if (this.#holding) { this.#holding = false; giveBackfill(this.#priority(), this.#owner); }
      log.warn("outflow", "the chat order builder could not dispatch", { mode: "outflow-chats", error: err.message });
      this.#fail(err);
      this.#pump();
    }
  }

  #attachWorker(sel: string): void {
    const mb = new MbProcess(sel, ["--builder", "outflow-chats", "--db", this.#path]);
    const owner = this.#owner = nextOwner++;
    this.#worker = mb;
    mb.on("message", (result: { done: boolean; error?: string }) => {
      if (this.#worker !== mb || this.#closed) return;
      if (this.#askedAt > 0) {
        readerTelemetry.recordCall(mb.engine, mb.mode, wall.now() - this.#askedAt, !result.error);
        this.#askedAt = 0;
      }
      if (this.#holding) { this.#holding = false; giveBackfill(this.#priority(), owner); }
      if (!result.done && !result.error) this.#timers.after(PAUSE_MS, () => { if (this.#worker === mb && !this.#closed) this.#answer(result); });
      else this.#answer(result);
    });
    mb.once("error", (error: Error) => log.warn("outflow", "the chat order builder failed", { engine: mb.engine, mode: mb.mode, error: error.message }));
    mb.once("exit", () => {
      releaseStoppedBackfill(this.#options.priority, owner);
      // (only the builder's own: one let go idle can end after the next one took the permit, as in requested-builder.ts)
      if (this.#worker === mb) {
        this.#holding = false;
        if (!this.#closed && this.#askedAt > 0) {
          readerTelemetry.recordCall(mb.engine, mb.mode, wall.now() - this.#askedAt, false);
          this.#askedAt = 0;
        }
      }
      this.#gone(mb);
    });
  }

  #dispatchNext(): void {
    if (this.#closed || this.#current !== null || this.#worker === null) return;
    const scope = this.#waiting.keys().next().value as string | undefined;
    if (scope === undefined) return;
    this.#current = scope;
    const worker = this.#worker;
    // (the reader's builder asked once it holds the permit; without it, not done)
    if (!takeBackfill(this.#priority(), this.#owner)) {
      this.#timers.after(PAUSE_MS, () => { if (this.#worker === worker && !this.#closed) this.#answer({ done: false }); });
      return;
    }
    this.#holding = true;
    this.#askedAt = wall.now();
    worker.postMessage({ scope });
  }

  /// A batch answered: an error fails every request; a scope done resolves its own, one not done goes to the back.
  #answer(result: { done: boolean; error?: string }): void {
    const scope = this.#current;
    this.#current = null;
    if (result.error) {
      this.#fail(new Error(result.error));
      this.#pump();
      return;
    }
    this.#retryMs = 250;
    const waiters = scope === null ? undefined : this.#waiting.get(scope);
    if (scope !== null && waiters) {
      if (result.done) for (const waiter of [...waiters]) { waiter.done(); waiter.resolve(); }
      else { this.#waiting.delete(scope); this.#waiting.set(scope, waiters); }
    }
    this.#pump();
  }

  /// The builder process ended: what it held is asked again of another, after a growing wait.
  #gone(worker: MbProcess): void {
    if (this.#worker !== worker) return;
    this.#worker = null;
    this.#current = null;
    if (this.#idle !== null) { this.#idle(); this.#idle = null; }
    if (this.#closed || this.#waiting.size === 0) return;
    const ms = this.#retryMs;
    this.#retryMs = Math.min(ms * 2, 30_000);
    this.#retry = this.#timers.after(ms, () => { this.#retry = null; this.#pump(); });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#retry !== null) this.#retry();
    this.#retry = null;
    if (this.#idle !== null) this.#idle();
    this.#idle = null;
    this.#fail(new Error("station stopping"));
    const worker = this.#worker;
    this.#worker = null;
    if (worker !== null) await worker.terminate();
    await this.#timers.close();
  }
}
