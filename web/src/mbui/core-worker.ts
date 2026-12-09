// The page's core worker (src/core/worker.ts) as the app's page keeps it (src/mbui/core.ts): one at a time, handed the
// accounts the sign-in page left (handover.ts) as it starts. One that ends (its `fatal`, or it fails to load or run)
// is let go of at once, whether or not the host was there yet to hear it, so the app's next `start` makes another
// (handed the accounts again) rather than talking to one that is gone; and the handover's wait ends with it. A core
// that is another now (`rejoin`: another tab's worker took it over, or the page came back from the back/forward cache)
// is handed the accounts still waiting again.
import { HANDOVER, Handover } from "./handover.ts";

/** What of a Worker this keeps to. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
}

export class CoreWorker<W extends WorkerLike> {
  #current: W | null = null;
  #handover = new Handover();
  /** The handover to the worker last started, answered or not: what the app's script waits for. */
  handOver: Promise<void> = Promise.resolve();

  /** The worker running, if one is. */
  get current(): W | null {
    return this.#current;
  }

  /** A worker made (`make`) where none runs, and handed the accounts: it, or null where one runs already. */
  start(make: () => W): W | null {
    if (this.#current) return null;
    const w = make();
    this.#current = w;
    this.handOver = this.#handover.start((m) => w.postMessage(m));
    return w;
  }

  /** What worker `from` said, looked at first: true where it was the handover's answer (the app's no more). */
  heard(data: unknown, from: W): boolean {
    if (typeof data !== "object" || data === null) return false;
    const d = data as { id?: unknown; error?: unknown; fatal?: unknown; rejoin?: unknown };
    if (d.id === HANDOVER) {
      this.#handover.answered(d.error !== undefined);
      return true;
    }
    if (d.fatal !== undefined) this.ended(from);
    if (d.rejoin === true && from === this.#current) this.#handover.rejoin((m) => from.postMessage(m));
    return false;
  }

  /** Worker `w` ended (its `fatal`, an error loading or running it): let go of. */
  ended(w: W): void {
    // (one let go of before: nothing of the one now)
    if (this.#current !== w) return;
    w.terminate();
    this.#current = null;
    this.#handover.gone();
  }

  /** The page's core asked again (shown again from the back/forward cache): reconnect and hand any waiting accounts again. */
  rejoined(): void {
    const w = this.#current;
    if (w) {
      w.postMessage({ join: true });
      this.#handover.rejoin((m) => w.postMessage(m));
    }
  }

  /** Stopped by the app: said goodbye to, ended, let go of. */
  stop(): void {
    const w = this.#current;
    this.#current = null;
    if (w) {
      w.postMessage({ bye: true });
      w.terminate();
    }
    this.#handover.gone();
  }
}
