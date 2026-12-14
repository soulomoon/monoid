// Each GET /drive/watch stream holds one file handle until it disconnects or the folder goes.
import { type FSWatcher, watch } from "node:fs";
import type { Clock } from "effect";
import { Fibers } from "../ops/fibers.ts";

const MOST = 256;
const SETTLE_MS = 250;

export class FolderWatches {
  readonly #stops = new Set<() => void>();
  readonly #time: Fibers;
  readonly #open: (dir: string) => FSWatcher;

  constructor(clock?: Clock.Clock, open: (dir: string) => FSWatcher = (dir) => watch(dir, { persistent: false })) {
    this.#time = new Fibers("drive watches", clock);
    this.#open = open;
  }

  /// Tells each burst once, and once more if the folder goes. Null when no watch is available.
  follow(dir: string, told: () => void): (() => void) | null {
    if (this.#stops.size >= MOST) return null;
    let watcher: FSWatcher;
    try {
      watcher = this.#open(dir);
    } catch {
      return null;
    }
    let settle: (() => void) | null = null;
    const stop = () => {
      if (!this.#stops.delete(stop)) return;
      settle?.();
      watcher.close();
    };
    this.#stops.add(stop);
    watcher.on("change", () => {
      if (settle || !this.#stops.has(stop)) return;
      settle = this.#time.after(SETTLE_MS, () => {
        settle = null;
        if (this.#stops.has(stop)) told();
      });
    });
    watcher.on("error", () => {
      if (!this.#stops.has(stop)) return;
      stop();
      told();
    });
    return stop;
  }

  close(): void {
    for (const stop of this.#stops) stop();
    void this.#time.close();
  }
}
