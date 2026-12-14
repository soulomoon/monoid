// One station writer. A move shuts admission before it waits, without holding or interrupting a turn.
// An admitted POST may still start a copy after the move began waiting. Resolve only at zero.
export class ChatWrites {
  readonly #moving = new Map<string, number>();
  readonly #writing = new Map<string, PromiseWithResolvers<void> & { count: number }>();

  moving(key: string): boolean {
    return this.#moving.has(key);
  }

  /// Preparing one chat and handing it over can overlap. Only the last release can wake it here.
  movingOut(keys: readonly string[], wake: (key: string) => void): () => void {
    for (const key of keys) this.#moving.set(key, (this.#moving.get(key) ?? 0) + 1);
    return () => {
      for (const key of keys) {
        const n = this.#moving.get(key)!;
        if (n > 1) this.#moving.set(key, n - 1);
        else {
          this.#moving.delete(key);
          wake(key);
        }
      }
    };
  }

  /// Called synchronously with admission, before even the first await (e.g. putting attachments in place).
  writing(keys: readonly string[]): () => void {
    const unique = new Set(keys);
    for (const key of unique) {
      const pending = this.#writing.get(key);
      if (pending) pending.count++;
      else this.#writing.set(key, { ...Promise.withResolvers<void>(), count: 1 });
    }
    return () => {
      for (const key of unique) {
        const pending = this.#writing.get(key)!;
        if (--pending.count === 0) {
          this.#writing.delete(key);
          pending.resolve();
        }
      }
      unique.clear();
    };
  }

  drained(keys: readonly string[]): Promise<void> | null {
    const pending: Promise<void>[] = [];
    for (const key of keys) {
      const writes = this.#writing.get(key);
      if (writes) pending.push(writes.promise);
    }
    return pending.length ? Promise.all(pending).then(() => {}) : null;
  }
}
