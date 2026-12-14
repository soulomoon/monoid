import { type WasmSqlite, memoryWasmDb, openWasmDb, openWasmDbSync } from "./wasm-sql.ts";
import { checkShutdown, pionDirectory } from "./pion-directory.ts";
import type { PionMemory } from "./pion-host.ts";
import { CORE_LOCK, loadSqlite } from "./sqlite.ts";

// account_db.pion and data.ts already encode the UTF-8 subject. Validate the escapes,
// including canonical spelling and UTF-8, and pass the original name to SQLite.
function accountName(name: string) {
  if (!/^account-(?:[A-Za-z0-9-]|_[0-9a-f]{2})+$/.test(name)) return false;
  for (const [escape] of name.matchAll(/_[0-9a-f]{2}/g)) {
    const byte = Number.parseInt(escape.slice(1), 16);
    if (/[A-Za-z0-9-]/.test(String.fromCharCode(byte))) return false;
  }
  try { decodeURIComponent(name.replaceAll("_", "%")); return true } catch { return false }
}

// One binding for one grant. A follower never starts SQLite. If pause fails,
// the caller must terminate this dedicated worker to release its OPFS handles.
export function pionSqliteOwner(dir: string) {
  let active: WasmSqlite | undefined;
  // SAH pool setAssociatedPath writes and flushes the mapping synchronously.
  // An exception can follow removal from its in-memory map. Only a new pool
  // can distinguish that case from an absent file.
  let unlinkFailure: { error: unknown } | undefined;
  const directory = pionDirectory(dir, CORE_LOCK, () => !!active && !unlinkFailure);
  const unclosed = new Set<string>();
  let pendingTopUp: Promise<void> | undefined;
  // No OPFS pool (sqlite.ts `hasPool`): every database is in memory this run, as the TypeScript core's web host did,
  // never a refusal the worker would restart on forever.
  let inMemory = false;
  // (a database takes its own file, its journal and in WAL its log: sqlite.ts `slots`)
  function canOpenSync(sqlite: WasmSqlite) {
    return typeof sqlite.openSync === "function" && typeof sqlite.freeCapacity === "function" && sqlite.freeCapacity() >= (sqlite.slots ?? 2);
  }
  function scheduleTopUp(sqlite: WasmSqlite) {
    const room = 2 * (sqlite.slots ?? 2);
    if (pendingTopUp || typeof sqlite.reserve !== "function" || typeof sqlite.freeCapacity !== "function" || sqlite.freeCapacity() >= room) return;
    pendingTopUp = sqlite.reserve(room).catch(() => {}).finally(() => { pendingTopUp = undefined });
  }
  function openAccount(sqlite: WasmSqlite, name: string) {
    if (unclosed.has(name)) throw new Error("Database already open");
    unclosed.add(name);
    // Both a failed PRAGMA and WasmSql.close can swallow a raw close error.
    // Retire the name only when the underlying handle actually closes.
    let opened = false;
    let failure: { error: unknown } | undefined;
    function track<T extends { close(): void }>(raw: T) {
      opened = true;
      const close = raw.close.bind(raw);
      raw.close = () => {
        try { close() } catch (error) { failure = { error }; throw error }
        unclosed.delete(name);
      };
      return raw;
    }
    function wrap<T extends { close(): void }>(db: T) {
      const close = db.close.bind(db);
      db.close = () => {
        close();
        if (failure) throw failure.error;
      };
      scheduleTopUp(sqlite);
      return db;
    }
    const tracked: WasmSqlite = {
      ...sqlite,
      open: async (path: string) => track(await sqlite.open(path)),
      ...(sqlite.openSync ? { openSync: (path: string) => track(sqlite.openSync!(path)) } : {}),
    };
    if (canOpenSync(sqlite)) {
      try {
        return wrap(openWasmDbSync(tracked, name));
      } catch (error) {
        if (!opened) unclosed.delete(name);
        throw error;
      }
    }
    return openWasmDb(tracked, name).then(wrap, error => {
      if (!opened) unclosed.delete(name);
      throw error;
    });
  }
  let binding: { stop: () => Promise<void>; shutdown: () => void } | undefined;
  let used = false;
  return {
    imports: directory.imports,
    bind(stop: () => Promise<void>, shutdown: () => void) {
      if (used || binding) throw new Error("SQLite owner already bound");
      if (typeof stop !== "function" || typeof shutdown !== "function") throw new Error("Missing SQLite cleanup");
      binding = { stop, shutdown };
    },
    open(name: string) {
      if (!active) throw new Error("SQLite requires the worker lock");
      if (name === ":memory:") return memoryWasmDb(active);
      if (inMemory) {
        if (name !== "drive-kept" && !accountName(name)) throw new Error("Invalid Pion database name");
        return memoryWasmDb(active);
      }
      if (name === "drive-kept") {
        if (canOpenSync(active)) {
          const db = openWasmDbSync(active, name);
          scheduleTopUp(active);
          return db;
        }
        const current = active;
        return openWasmDb(current, name).then(db => {
          scheduleTopUp(current);
          return db;
        });
      }
      if (!accountName(name)) throw new Error("Invalid Pion database name");
      if (unlinkFailure) throw unlinkFailure.error;
      return openAccount(active, name);
    },
    deleteDatabase(mem: PionMemory, root: string, name: string) {
      if (!active || !directory.ownsDatabases(mem, root)) throw new Error("SQLite requires the directory lock");
      if (!accountName(name)) throw new Error("Invalid Pion database name");
      if (unclosed.has(name)) throw new Error("Database still open");
      if (inMemory) return; // nothing of it was ever written down
      if (unlinkFailure) throw unlinkFailure.error;
      try {
        for (const suffix of ["", "-journal", "-wal"]) active.unlink(`/${name}.sqlite3${suffix}`);
      } catch (error) {
        unlinkFailure = { error };
        throw error;
      }
    },
    async startHeld() {
      if (used || !binding) throw new Error("SQLite owner requires a bound core and shell");
      const { stop, shutdown } = binding;
      binding = undefined;
      used = true;
      const releaseDir = directory.attach();
      let sqlite: Awaited<ReturnType<typeof loadSqlite>> | undefined;
      try {
        sqlite = await loadSqlite(false);
        if (!sqlite.capi) throw new Error("SQLite budget support is required");
        inMemory = !sqlite.hasPool;
        active = sqlite;
      } catch (e) {
        active = undefined;
        try { sqlite?.pause() } catch {}
        try { releaseDir() } catch {}
        throw e;
      }
      let closed = false;
      return {
        sqlite,
        async close() {
          if (closed) return;
          closed = true;
          const errors: unknown[] = [];
          try { await stop() } catch (e) { errors.push(e) }
          if (pendingTopUp) await pendingTopUp;
          active = undefined;
          try { shutdown() } catch (e) { errors.push(e) }
          try { sqlite!.pause() } catch (e) { errors.push(e) }
          try { releaseDir() } catch (e) { errors.push(e) }
          checkShutdown(errors);
        },
      };
    },
    async run<T>(use: (sqlite: WasmSqlite) => Promise<T>, wait = true) {
      return directory.run(async held => {
        if (!held) return { held: false as const };
        if (!binding) throw new Error("SQLite owner requires a core and shell");
        const { stop, shutdown } = binding;
        binding = undefined;
        used = true;
        const sqlite = await loadSqlite(true);
        const errors: unknown[] = [];
        let value: T;
        try {
          // Pion maintenance treats no_budgets as permission to run without a limit.
          if (!sqlite.capi) throw new Error("SQLite budget support is required");
          active = sqlite;
          value = await use(sqlite);
        } catch (e) { errors.push(e) }
        // Await the same stop as the caller, including a suspended open and IDB
        // completion. A trap can prevent Wasm from ever calling bsh_stop.
        try { await stop() } catch (e) { errors.push(e) }
        if (pendingTopUp) await pendingTopUp;
        active = undefined;
        try { shutdown() } catch (e) { errors.push(e) }
        try { sqlite.pause() } catch (e) { errors.push(e) }
        checkShutdown(errors);
        return { held: true as const, value: value! };
      }, wait);
    },
  };
}
