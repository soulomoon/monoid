import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Effect } from "effect";
import { Asks } from "../src/asks.ts";
import { AccountDb } from "../src/db/account.ts";
import { SqlError, type SqlRow, type SqlValue } from "../src/host.ts";
import { WasmSql, WebHost, type WasmDb, type WasmSqlite, type WasmStmt } from "../src/hosts/web.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { run } from "./run.ts";

class FakeSQLite3Error extends Error {
  readonly resultCode: number;
  constructor(resultCode: number, message: string) {
    super(message);
    this.name = "SQLite3Error";
    this.resultCode = resultCode;
  }
}

function sqliteErr(resultCode: number, label: string): FakeSQLite3Error {
  return new FakeSQLite3Error(resultCode, `${label}: sqlite3 result code ${resultCode}`);
}

test("WasmSql bounds prepared statement cache and finalizes LRU entries", () => {
  const prepared: string[] = [];
  const finalized: string[] = [];
  const db: WasmDb = {
    exec() {},
    changes() {
      return 0;
    },
    close() {},
    prepare(sql: string): WasmStmt {
      prepared.push(sql);
      const stmt: WasmStmt = {
        bind() {
          return stmt;
        },
        step() {
          return false;
        },
        get(into) {
          return into;
        },
        reset() {
          return stmt;
        },
        finalize() {
          finalized.push(sql);
        },
      };
      return stmt;
    },
  };

  const sql = new WasmSql(db);
  for (let i = 0; i < 256; i++) sql.all(`SELECT ${i}`);
  assert.equal(prepared.length, 256);
  assert.equal(finalized.length, 0);

  // Touch SELECT 0 so it becomes most-recently-used; SELECT 1 should be evicted next.
  sql.all("SELECT 0");
  assert.equal(prepared.length, 256);

  sql.all("SELECT 256");
  assert.deepEqual(finalized, ["SELECT 1"]);

  // SELECT 0 is still cached; SELECT 1 must be re-prepared (evicting SELECT 2).
  sql.all("SELECT 0");
  assert.equal(prepared.length, 257);
  sql.all("SELECT 1");
  assert.equal(prepared.length, 258);
  assert.deepEqual(finalized, ["SELECT 1", "SELECT 2"]);

  sql.close();
  assert.equal(finalized.length, 258);
});

test("Asks picture cache evicts oldest settled entries when over byte budget without clearing hot ones", async () => {
  const host = new FakeHost();
  let fetches = 0;
  const payload = new Uint8Array(5 * 1024 * 1024); // 5 MiB each; 16 MiB budget holds at most 3
  host.onFetch(() => {
    fetches++;
    return { status: 200, headers: [["content-type", "image/png"]], body: payload };
  });
  const asks = new Asks(host, () => Effect.succeed([]));
  // Fetch 4 distinct 5 MiB pictures (20 MiB > 16 MiB mem budget); p0 should be evicted from memory cache while p1..p3 stay hot.
  for (let i = 0; i < 4; i++) await run(asks.picture(`https://example.test/p${i}.png`));
  assert.equal(fetches, 4);

  // Accessing p3 hits the in-memory cache (0 new fetches, 0 storage reads needed).
  const beforeHot = fetches;
  await run(asks.picture("https://example.test/p3.png"));
  assert.equal(fetches, beforeHot);
});

test("WasmSql.run and WasmSql.all preserve SqlError when reset(true) rethrows SQLite3Error after step() fails", () => {
  const cases: { label: string; code: number; kind: SqlError["kind"] }[] = [
    { label: "SQLITE_CORRUPT", code: 11, kind: "corrupt" },
    { label: "SQLITE_IOERR", code: 10, kind: "full" },
    { label: "SQLITE_IOERR_READ", code: 266, kind: "full" },
  ];

  for (const { label, code, kind } of cases) {
    for (const method of ["run", "all"] as const) {
      let resets = 0;
      let lastErr: Error | null = null;
      const db: WasmDb = {
        exec() {},
        changes: () => 0,
        close() {},
        prepare(): WasmStmt {
          const stmt: WasmStmt = {
            bind: () => stmt,
            step() {
              lastErr = sqliteErr(code, label);
              throw lastErr;
            },
            get: (into) => into,
            reset(clearBindings) {
              assert.equal(clearBindings, true);
              resets++;
              const err = lastErr;
              lastErr = null;
              if (err) throw err;
              return stmt;
            },
            finalize() {},
          };
          return stmt;
        },
      };

      const sql = new WasmSql(db);
      assert.throws(
        () => (method === "run" ? sql.run("UPDATE t SET v = ?", [1]) : sql.all("SELECT v FROM t WHERE id = ?", [1])),
        (e: unknown) => {
          assert.ok(e instanceof SqlError, `${method} ${label} must throw SqlError, got ${(e as Error)?.name}`);
          assert.equal(e.kind, kind, `${method} ${label} kind`);
          return true;
        },
      );
      assert.equal(resets, 1, `${method} ${label} must still call reset(true)`);
    }
  }
});

test("WasmSql.run and WasmSql.all map reset(true) error to SqlError when step() succeeded", () => {
  for (const method of ["run", "all"] as const) {
    const db: WasmDb = {
      exec() {},
      changes: () => 1,
      close() {},
      prepare(): WasmStmt {
        const stmt: WasmStmt = {
          bind: () => stmt,
          step: () => false,
          get: (into) => into,
          reset() {
            throw sqliteErr(10, "SQLITE_IOERR");
          },
          finalize() {},
        };
        return stmt;
      },
    };
    const sql = new WasmSql(db);
    assert.throws(
      () => (method === "run" ? sql.run("DELETE FROM t") : sql.all("SELECT 1")),
      (e: unknown) => {
        assert.ok(e instanceof SqlError, `${method} reset error must throw SqlError`);
        assert.equal(e.kind, "full");
        return true;
      },
    );
  }
});

test("WasmSql.close and LRU eviction tolerate finalize() errors and still close db", () => {
  let dbClosed = 0;
  const finalized: string[] = [];
  const db: WasmDb = {
    exec() {},
    changes: () => 0,
    close() {
      dbClosed++;
    },
    prepare(sql: string): WasmStmt {
      const stmt: WasmStmt = {
        bind: () => stmt,
        step: () => false,
        get: (into) => into,
        reset: () => stmt,
        finalize() {
          finalized.push(sql);
          if (sql === "SELECT 0" || sql === "SELECT 1") throw sqliteErr(11, "SQLITE_CORRUPT");
        },
      };
      return stmt;
    },
  };

  const sql = new WasmSql(db);
  // Fill cache to 256 then trigger LRU eviction of SELECT 0 whose finalize() throws.
  for (let i = 0; i < 257; i++) sql.all(`SELECT ${i}`);
  assert.deepEqual(finalized, ["SELECT 0"]);

  // Close with SELECT 1 still throwing in finalize(): remaining statements and db.close() must still run.
  sql.close();
  assert.equal(dbClosed, 1);
  assert.equal(finalized.length, 257);
});

test("WebHost.openDb closes db handle on PRAGMA failure and maps SQLITE_CORRUPT / SQLITE_IOERR via webSqlError", async () => {
  const cases: { label: string; code: number; kind: SqlError["kind"] }[] = [
    { label: "SQLITE_CORRUPT", code: 11, kind: "corrupt" },
    { label: "SQLITE_IOERR", code: 10, kind: "full" },
  ];

  for (const { label, code, kind } of cases) {
    let closed = 0;
    const sqlite: WasmSqlite = {
      open(): WasmDb {
        return {
          exec() {
            throw sqliteErr(code, label);
          },
          prepare(): WasmStmt {
            throw new Error("unexpected prepare");
          },
          changes: () => 0,
          close() {
            closed++;
          },
        };
      },
      memory(): WasmDb {
        throw new Error("unexpected memory");
      },
      unlink: () => false,
      reserve: async () => {},
    };

    const host = new WebHost(() => {}, false, async () => sqlite);
    const err = await Effect.runPromise(Effect.flip(host.openDb("acct")));
    assert.equal(closed, 1, `${label} openDb must close db handle when PRAGMA fails`);
    assert.ok(err instanceof SqlError, `${label} openDb must fail with SqlError`);
    assert.equal(err.kind, kind, `${label} openDb SqlError kind`);
  }
});

test("AccountDb intercepts WasmSql SQLITE_CORRUPT and SQLITE_IOERR even when reset(true) rethrows", async () => {
  const inner = new DatabaseSync(":memory:");
  let fault: FakeSQLite3Error | null = null;
  let lastChanges = 0;
  const wasmDb: WasmDb = {
    exec(sql: string) {
      inner.exec(sql);
    },
    changes: () => lastChanges,
    close() {
      inner.close();
    },
    prepare(sql: string): WasmStmt {
      const prepared = inner.prepare(sql);
      prepared.setReturnArrays(true);
      const isQuery = /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql);
      let bound: SqlValue[] = [];
      let rows: SqlRow[] | null = null;
      let index = 0;
      let lastErr: FakeSQLite3Error | null = null;
      const stmt: WasmStmt = {
        bind(params) {
          bound = [...params];
          return stmt;
        },
        step() {
          if (fault && /^INSERT\b/i.test(sql)) {
            lastErr = fault;
            throw lastErr;
          }
          if (rows === null) {
            if (isQuery) {
              rows = prepared.all(...bound) as unknown as SqlRow[];
              index = 0;
            } else {
              const res = prepared.run(...bound);
              lastChanges = Number(res.changes);
              rows = [];
              return false;
            }
          }
          if (index < rows.length) {
            index++;
            return true;
          }
          return false;
        },
        get(into) {
          const row = rows![index - 1]!;
          into.length = row.length;
          for (let i = 0; i < row.length; i++) into[i] = row[i];
          return into;
        },
        reset(clearBindings) {
          rows = null;
          index = 0;
          if (clearBindings) bound = [];
          const err = lastErr;
          lastErr = null;
          if (err) throw err;
          return stmt;
        },
        finalize() {},
      };
      return stmt;
    },
  };

  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const wasmSql = new WasmSql(wasmDb);
  const db = new AccountDb("sub-1", "acct-1", wasmSql, runner, {
    tone: () => null,
    asks: () => false,
    state: () => null,
    watched: () => false,
  });
  const fullCalls: [boolean, string | null][] = [];
  db.onFull = (full, error) => fullCalls.push([full, error]);

  // 1. SQLITE_CORRUPT on step() + reset(true): AccountDb must catch SqlError and not leak raw SQLite3Error.
  fault = sqliteErr(11, "SQLITE_CORRUPT");
  assert.doesNotThrow(() => db.setMeta("k1", "v1"));
  db.commitNow();
  assert.equal(fullCalls.length, 0);

  // 2. SQLITE_IOERR on step() + reset(true): AccountDb must catch SqlError("full") and fire onFull(true, ...).
  fault = sqliteErr(10, "SQLITE_IOERR");
  assert.doesNotThrow(() => db.setMeta("k2", "v2"));
  db.commitNow();
  assert.equal(fullCalls.length, 1);
  assert.equal(fullCalls[0]![0], true);
  assert.match(fullCalls[0]![1] ?? "", /SQLITE_IOERR/);

  fault = null;
  db.close();
  runner.close(runner.root);
});
