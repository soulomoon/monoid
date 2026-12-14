// The web host's journal choice and pool slots (web/src/core/sqlite.ts) on a made-up pool and browser: WAL only on
// Chromium where a flush costs what a disk's does, measured once and kept; in WAL each database is given room for its
// log before SQLite makes it. test/browser/opfs-journal.mjs runs the same in Chromium itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { WasmSqlite } from "../web/src/core/wasm-sql.ts";

const source = readFileSync(new URL("../web/src/core/sqlite.ts", import.meta.url), "utf8");
const adapter = stripTypeScriptTypes(source.slice(source.indexOf("export async function loadSqlite"))
  .replace(/^export /, "")
  .replace('import("@sqlite.org/sqlite-wasm")', "module"));

type Kept = { bytes: Uint8Array | null };
type Browser = { brand?: string; flushMs?: number; kept?: Kept; directory?: () => never };

function pool(capacity: number) {
  const files = new Set<string>();
  const requests: number[] = [];
  const add = (path: string) => {
    if (!files.has(path) && files.size >= capacity) throw new Error("SQLITE_CANTOPEN " + path);
    files.add(path);
  };
  return {
    files, requests,
    getFileNames: () => [...files],
    getCapacity: () => capacity,
    unlink: (path: string) => files.delete(path),
    async reserveMinimumCapacity(min: number) {
      requests.push(min);
      await Promise.resolve();
      capacity = Math.max(capacity, min);
    },
    OpfsSAHPoolDb: class {
      readonly path: string;
      constructor(path: string) { this.path = path; add(path) }
      // (in WAL SQLite makes the log as it first writes, as it does the journal in TRUNCATE)
      exec(sql: string) { if (!sql.startsWith("PRAGMA")) add(this.path + "-wal") }
      close() {}
    },
  };
}

async function load(p: ReturnType<typeof pool>, browser: Browser = {}, asked?: string) {
  const kept = browser.kept ?? { bytes: null };
  const measured = { flushes: 0, directories: 0 };
  let clock = 0;
  const file = {
    async getFile() { const bytes = kept.bytes ?? new Uint8Array(); return { size: bytes.length, arrayBuffer: async () => bytes.slice().buffer } },
    async createSyncAccessHandle() {
      let bytes = new Uint8Array();
      return {
        write(data: Uint8Array, { at }: { at: number }) {
          const grown = new Uint8Array(Math.max(bytes.length, at + data.length));
          grown.set(bytes);
          grown.set(data, at);
          bytes = grown;
          return data.length;
        },
        flush() { measured.flushes++; clock += browser.flushMs ?? 0; kept.bytes = bytes },
        truncate(size: number) { bytes = bytes.slice(0, size) },
        close() {},
      };
    },
  };
  const directory = { getDirectoryHandle: async () => ({ getFileHandle: async () => file }) };
  const navigator = browser.brand === undefined ? undefined : {
    userAgentData: { brands: [{ brand: "Not=A?Brand" }, { brand: browser.brand }] },
    storage: { getDirectory: async () => { measured.directories++; return browser.directory ? browser.directory() : directory } },
  };
  const sqlite: WasmSqlite & { hasPool: boolean } = await runInNewContext(adapter + "\nloadSqlite()", {
    module: { default: async () => ({ installOpfsSAHPoolVfs: async () => p }) },
    wasmCapiOf: () => undefined,
    navigator,
    performance: { now: () => clock },
    __STILLFAIL_SQLITE_JOURNAL__: asked,
  });
  return { sqlite, measured, kept };
}

test("Chromium on a disk (a flush of ms) opens in WAL, keeps what it measured and reads it back next time", async () => {
  const first = await load(pool(12), { brand: "Chromium", flushMs: 2 });
  assert.deepEqual([first.sqlite.journal, first.sqlite.slots], ["wal", 3]);
  // (three flushes measured, one keeping what they said)
  assert.equal(first.measured.flushes, 4);
  assert.deepEqual([...first.kept.bytes!], [1]);
  const again = await load(pool(12), { brand: "Chromium", flushMs: 0, kept: first.kept });
  assert.deepEqual([again.sqlite.journal, again.measured.flushes], ["wal", 0]);
});

test("TRUNCATE where a flush is free (incognito), on other engines, where OPFS refuses, and as asked", async () => {
  const memory = await load(pool(12), { brand: "Chromium", flushMs: 0.01 });
  assert.deepEqual([memory.sqlite.journal, memory.sqlite.slots, [...memory.kept.bytes!]], ["truncate", 2, [2]]);
  const kept = await load(pool(12), { brand: "Chromium", flushMs: 5, kept: { bytes: new Uint8Array([2]) } });
  assert.deepEqual([kept.sqlite.journal, kept.measured.flushes], ["truncate", 0]);
  for (const browser of [{}, { brand: "Firefox", flushMs: 5 }, { brand: "WebKit", flushMs: 5 }]) {
    const other = await load(pool(12), browser);
    assert.deepEqual([other.sqlite.journal, other.measured.directories], ["truncate", 0], JSON.stringify(browser));
  }
  const refused = await load(pool(12), { brand: "Chromium", flushMs: 5, directory: () => { throw new Error("SecurityError") } });
  assert.equal(refused.sqlite.journal, "truncate");
  const held = await load(pool(12), { brand: "Chromium", flushMs: 5 }, "truncate");
  assert.deepEqual([held.sqlite.journal, held.measured.directories], ["truncate", 0]);
  const forced = await load(pool(12), {}, "wal");
  assert.equal(forced.sqlite.journal, "wal");
});

test("in WAL each open makes room for the database, its journal and its log, so its first write finds a slot", async () => {
  const p = pool(1);
  const { sqlite } = await load(p, {}, "wal");
  // (the headroom: three databases' three files)
  assert.deepEqual(p.requests, [9]);
  const [a, b] = await Promise.all([sqlite.open("/a.sqlite3"), sqlite.open("/b.sqlite3")]);
  a.exec("CREATE TABLE a(x)");
  b.exec("CREATE TABLE b(x)");
  assert.deepEqual([...p.files].sort(), ["/a.sqlite3", "/a.sqlite3-wal", "/b.sqlite3", "/b.sqlite3-wal"]);
  assert.deepEqual(p.requests, [9, 3, 6]);
  // Six counted (journals not made yet included) of nine: room for one more opened at once, its log included.
  assert.equal(sqlite.freeCapacity!(), 3);
  const c = sqlite.openSync!("/c.sqlite3");
  c.exec("CREATE TABLE c(x)");
  assert.equal(sqlite.freeCapacity!(), 0);
  // Opened again, nothing more is asked for.
  await sqlite.open("/a.sqlite3");
  assert.deepEqual(p.requests, [9, 3, 6, 9]);
});

test("in TRUNCATE the pool is asked for what it always was", async () => {
  const p = pool(1);
  const { sqlite } = await load(p);
  assert.deepEqual([sqlite.journal, sqlite.slots], ["truncate", 2]);
  assert.deepEqual(p.requests, [6]);
  await sqlite.open("/a.sqlite3");
  assert.deepEqual(p.requests, [6, 2]);
});

test("openWasmDb puts a database in WAL on SQLite's own build, and one SQLite keeps out of WAL in its rollback journal", async () => {
  const { openWasmDb, WASM_PRAGMAS } = await import("../web/src/core/wasm-sql.ts");
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const opened = (path: string, journal: "wal" | "truncate") => openWasmDb({
    journal, open: async () => new sqlite3.oo1.DB(path) as never, memory: () => { throw new Error("unused") }, unlink: () => false,
  }, "x");
  const pragmas = ["locking_mode", "journal_mode", "synchronous", "cache_size", "journal_size_limit", "wal_autocheckpoint"];
  const wal = await opened("/web-sqlite-journal-wal.sqlite3", "wal");
  wal.exec("CREATE TABLE t(x); INSERT INTO t VALUES (1)");
  assert.deepEqual(pragmas.map(k => wal.all(`PRAGMA ${k}`)[0]![0]), ["exclusive", "wal", 1, -16384, 4194304, 1000]);
  wal.close();
  // Reopened as an older build would, in TRUNCATE alone: what was committed is there, the file back in TRUNCATE.
  const back = await opened("/web-sqlite-journal-wal.sqlite3", "truncate");
  assert.deepEqual([back.all("SELECT x FROM t")[0]![0], back.all("PRAGMA journal_mode")[0]![0]], [1, "truncate"]);
  back.close();
  // (an in-memory database has no journal to put in WAL: the TRUNCATE settings follow and nothing fails)
  const memory = await opened(":memory:", "wal");
  assert.deepEqual([memory.all("PRAGMA journal_mode")[0]![0], memory.all("PRAGMA locking_mode")[0]![0]], ["memory", "exclusive"]);
  memory.close();
  assert.match(WASM_PRAGMAS.wal, /^PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL;/);
});
