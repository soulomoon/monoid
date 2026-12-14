// The page's core worker (src/core/worker.ts) as the app's page keeps it (src/mbui/core.ts): one at a time, handed the
// accounts the sign-in page left (handover.ts) as it starts. One that ends (its `fatal`, or it fails to load or run)
// is let go of at once, whether or not the host was there yet to hear it, so the app's next `start` makes another
// (handed the accounts again) rather than talking to one that is gone; and the handover's wait ends with it. A core
// that is another now (`rejoin`: another tab's worker took it over, or the page came back from the back/forward cache)
// is handed the accounts still waiting again. A frozen page ends its worker but keeps the handover until it returns.
import { HANDOVER, Handover } from "./handover.ts";

/** What of a Worker this keeps to. */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
}

export class CoreWorker<W extends WorkerLike> {
  #current: W | null = null;
  #make: (() => W) | null = null;
  #suspended = false;
  #handover = new Handover();
  /** The handover to the worker last started, answered or not: what the app's script waits for. */
  handOver: Promise<void> = Promise.resolve();

  /** The worker running, if one is. */
  get current(): W | null {
    return this.#current;
  }

  /** Start once while the page can run and hand the worker the accounts. */
  start(make: () => W): W | null {
    if (this.#current || this.#suspended) return null;
    const w = make();
    this.#make = make;
    this.#current = w;
    this.handOver = this.#handover.start((m) => w.postMessage(m));
    return w;
  }

  /** Release the worker and its open files. Keep the same wait for any accounts still in transit. */
  suspend(): void {
    this.#suspended = true;
    const w = this.#current;
    this.#current = null;
    w?.terminate();
  }

  resume(rejoin: () => void): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    if (!this.#make) return;
    try {
      this.#current = this.#make();
      rejoin();
      this.rejoined();
    } catch (error) {
      this.#end();
      throw error;
    }
  }

  /** Keep old workers' messages and handover answers out of the app. */
  heard(data: unknown, from: W): boolean {
    if (from !== this.#current) return true;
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
    if (this.#current === w) this.#end();
  }

  #end(): void {
    const w = this.#current;
    this.#current = null;
    this.#make = null;
    w?.terminate();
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
    this.#current?.postMessage({ bye: true });
    this.#end();
  }
}
