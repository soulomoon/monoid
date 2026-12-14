export class MemoryStorage {
  map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

type Handler = ((e?: unknown) => void) | null;

/** IndexedDB as far as the core's web host and the console use it: databases by name and version, stores of values. */
export class FakeIndexedDB {
  dbs = new Map<string, FakeDb>();
  open(name: string, version?: number) {
    const request = { result: null as FakeDb | null, error: null, transaction: null as { abort(): void } | null, onsuccess: null as Handler, onerror: null as Handler, onupgradeneeded: null as Handler };
    queueMicrotask(() => {
      const had = this.dbs.get(name);
      const db = had ?? new FakeDb();
      const old = had?.version ?? 0;
      request.result = db;
      if (version !== undefined && version > old) {
        let aborted = false;
        request.transaction = { abort: () => { aborted = true; } };
        db.version = version;
        request.onupgradeneeded?.({ oldVersion: old });
        if (aborted) return request.onerror?.();
        this.dbs.set(name, db);
      }
      request.onsuccess?.();
    });
    return request;
  }
}

export class FakeDb {
  version = 0;
  stores = new Map<string, Map<IDBValidKey, unknown>>();
  objectStoreNames = { contains: (n: string) => this.stores.has(n) };
  onversionchange: Handler = null;
  createObjectStore(n: string) { this.stores.set(n, new Map()); }
  transaction(name: string) {
    const store = this.stores.get(name)!;
    let pending = 0;
    let finished = false;
    const settled = () => {
      if (pending > 0 || finished) return;
      finished = true;
      queueMicrotask(() => tx.oncomplete?.());
    };
    // (as a browser's: it ends once nothing is asked of it as the page goes back to its loop, not at a microtask)
    const idle = () => setImmediate(settled);
    const request = <T>(run: () => T) => {
      if (finished) throw new Error("TransactionInactiveError");
      pending++;
      const r = { result: undefined as unknown, onsuccess: null as Handler, onerror: null as Handler };
      queueMicrotask(() => { r.result = run(); r.onsuccess?.(); pending--; idle(); });
      return r;
    };
    const tx = {
      oncomplete: null as Handler, onerror: null as Handler, onabort: null as Handler, error: null,
      abort() { if (finished) return; finished = true; queueMicrotask(() => tx.onabort?.()); },
      objectStore: () => ({
        get: (k: IDBValidKey) => request(() => store.get(k)),
        put: (v: unknown, k: IDBValidKey) => { const value = structuredClone(v); return request(() => { store.set(k, value); }); },
        delete: (k: IDBValidKey) => request(() => { store.delete(k); }),
      }),
    };
    // (one asked nothing of completes)
    idle();
    return tx;
  }
  close() {}
}
