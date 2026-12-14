import type { WebStorage } from "./web-idb.ts";
import type { PionMemory } from "./pion-host.ts";

// The callback and its owner can observe the same rejected stop. Keep its causes
// once, in order, without unwrapping an unrelated AggregateError from the caller.
class ShutdownError extends AggregateError {}
export function checkShutdown(errors: unknown[]) {
  if (!errors.length) return;
  if (errors.every(e => e === errors[0])) throw errors[0];
  const causes = [...new Set(errors.flatMap(e => e instanceof ShutdownError ? e.errors : [e]))];
  if (causes.length === 1) throw causes[0];
  if (causes.length) throw new ShutdownError(causes, "Pion worker shutdown failed");
}

const limit = 16 * 1024 * 1024;
const key = "accounts";
type SyncReader = { sync(): void; read(): Uint8Array | undefined };

// One per worker instance. The lock callback bounds the lifetime of the directory handle.
// A competing start still goes through the core so it emits its own data_dir_locked.
export function pionDirectory(dir: string, lockName: string, databasesReady?: () => boolean) {
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let databaseOwner: PionMemory | undefined;
  let leased = false;
  let next = 0n;
  let handle = 0n;
  let release: (() => void) | undefined;
  return {
    ownsDatabases(mem: PionMemory, root: string) {
      return leased && handle !== 0n && databaseOwner === mem && root === dir;
    },
    // For a caller (like worker.ts) that already holds `lockName` via navigator.locks.
    attach() {
      if (leased) throw new Error("Directory lock already attached");
      leased = true;
      return () => {
        leased = false;
        databaseOwner = undefined;
        handle = 0n;
        const cleanup = release;
        release = undefined;
        cleanup?.();
      };
    },
    async run<T>(use: (held: boolean) => Promise<T>, wait = false) {
      return navigator.locks.request(lockName, { mode: "exclusive", ifAvailable: !wait }, async lock => {
        if (!lock) return use(false);
        leased = true;
        const errors: unknown[] = [];
        let result: T;
        try { result = await use(true) } catch (e) { errors.push(e) }
        leased = false;
        databaseOwner = undefined;
        handle = 0n;
        const cleanup = release;
        release = undefined;
        try { cleanup?.() } catch (e) { errors.push(e) }
        checkShutdown(errors);
        return result!;
      });
    },
    imports(mem: PionMemory, accounts: WebStorage | SyncReader) {
      if ("get" in accounts && !mem.suspending) throw new Error("IndexedDB accounts require JSPI");
      let data = 0n;
      let len = 0n;
      let id = 0n;
      function clear() {
        if (!data) return;
        const ptr = data, size = len;
        data = len = 0n;
        const errors: unknown[] = [];
        try { mem.view(ptr, size).fill(0) } catch (e) { errors.push(e) }
        try { mem.free(ptr) } catch (e) { errors.push(e) }
        checkShutdown(errors);
      }
      function matches(ptr: bigint, size: bigint) {
        return size > 0n && size < 3840n && decode.decode(mem.view(ptr, size)) === dir;
      }
      function held() {
        return leased && id !== 0n && id === handle;
      }
      function owns(ptr: bigint, size: bigint) {
        return held() && matches(ptr, size);
      }
      function publish(bytes: Uint8Array | undefined) {
        if (bytes === undefined) return 0;
        if (bytes.length > limit) return -1;
        len = BigInt(bytes.length);
        data = mem.alloc(len || 1n);
        mem.view(data, len).set(bytes);
        return 1;
      }
      const common = {
        pion_core_dir_owner_lock_acquire(ptr: bigint, size: bigint) {
          if (!leased || handle) return 0n;
          if (!matches(ptr, size)) return -1n;
          if (databasesReady) databaseOwner = mem;
          release = clear;
          id = handle = ++next;
          return id;
        },
        pion_core_dir_owner_lock_release(ticket: bigint) {
          if (id && ticket === id && ticket === handle) {
            id = handle = 0n;
            databaseOwner = undefined;
            release = undefined;
            clear();
          }
        },
        pion_core_accounts_data: () => data,
        pion_core_accounts_len: () => len,
      };
      if (!("get" in accounts)) {
        return {
          ...common,
          pion_core_accounts_sync_dir(ptr: bigint, size: bigint) {
            if (!held() || size <= 0n || size >= 3840n) return -1;
            try {
              const path = decode.decode(mem.view(ptr, size));
              if (path === dir) accounts.sync();
              else if (path !== dir + "/databases" || !databasesReady?.()) return -1;
              return 0;
            } catch { return -1 }
          },
          pion_core_accounts_read(ptr: bigint, size: bigint) {
            clear();
            if (!owns(ptr, size)) return -1;
            try { return publish(accounts.read()) } catch { return -1 }
          },
        };
      }
      // JSPI suspends the current turn until the transaction completes or aborts.
      // No extra writer queue: the same serial entry also orders stop and lock release.
      return {
        ...common,
        async pion_core_accounts_sync_dir(ptr: bigint, size: bigint) {
          if (!held() || size <= 0n || size >= 3840n) return -1;
          try {
            const path = decode.decode(mem.view(ptr, size));
            if (path === dir) await accounts.barrier(key);
            else if (path !== dir + "/databases" || !databasesReady?.()) return -1;
            return 0;
          } catch { return -1 }
        },
        async pion_core_accounts_read(ptr: bigint, size: bigint) {
          clear();
          if (!owns(ptr, size)) return -1;
          const ticket = id;
          let bytes;
          try { bytes = await accounts.get(key) } catch { return -1 }
          return ticket === handle && ticket === id ? publish(bytes) : -1;
        },
        async pion_core_accounts_write_atomic(ptr: bigint, size: bigint, value: bigint, n: bigint) {
          if (!owns(ptr, size) || n < 0n || n > BigInt(limit) || (!value && n)) return -1;
          const copy = mem.view(value, n).slice();
          try { await accounts.set(key, copy, "strict"); return 0 }
          catch { return -1 }
          finally { copy.fill(0) }
        },
        async pion_core_accounts_remove_atomic(ptr: bigint, size: bigint) {
          if (!owns(ptr, size)) return -1;
          try { await accounts.delete(key, "strict"); return 0 } catch { return -1 }
        },
      };
    },
  };
}
