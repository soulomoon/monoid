import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Effect } from "effect";
import { Asks } from "../src/asks.ts";
import { AccountDb } from "../src/db/account.ts";
import { SqlError, type SqlRow, type SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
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
      async open(): Promise<WasmDb> {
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

// Run the worker's SQLite adapter with the real WebHost. The pool allocates the journal only on first write.
const sqliteSource = readFileSync(new URL("../../../web/src/core/sqlite.ts", import.meta.url), "utf8");
const adapter = stripTypeScriptTypes(sqliteSource.slice(sqliteSource.indexOf("export async function loadSqlite"))
  .replace(/^export /, "")
  .replace('import("@sqlite.org/sqlite-wasm")', "module"));

async function poolWith(capacity: number, names: string[] = []) {
  const files = new Set(names);
  const requests: number[] = [];
  let active = 0, peak = 0;
  const fault = sqliteErr(10, "SQLITE_IOERR");
  const add = (path: string) => {
    if (!files.has(path) && files.size >= capacity) throw sqliteErr(14, "SQLITE_CANTOPEN " + path);
    files.add(path);
  };
  const pool = {
    fail: "",
    getFileCount: () => files.size,
    getFileNames: () => [...files],
    unlink: (path: string) => files.delete(path),
    async reserveMinimumCapacity(min: number) {
      requests.push(min);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (pool.fail === "reserve") {
        pool.fail = "";
        throw fault;
      }
      capacity = Math.max(capacity, min);
      return capacity;
    },
    OpfsSAHPoolDb: class {
      path: string;
      constructor(path: string) {
        this.path = path;
        add(path);
        if (pool.fail === "open") {
          pool.fail = "";
          throw fault;
        }
      }
      exec(sql: string) {
        if (!sql.startsWith("PRAGMA")) add(this.path + "-journal");
      }
      close() {}
    },
  };
  const sqlite: WasmSqlite = await runInNewContext(adapter + "\nloadSqlite()", {
    module: { default: async () => ({ installOpfsSAHPoolVfs: async () => pool }) },
    wasmCapiOf: () => undefined,
  });
  const host = new WebHost(() => {}, false, async () => sqlite);
  return { files, requests, pool, fault, sqlite, host, peak: () => peak, capacity: () => capacity };
}

for (const slots of [1, 2, 3, 6]) {
  test(`two databases can both write after a concurrent open with ${slots} pool slots`, async () => {
    const p = await poolWith(slots);
    const [drive, account] = await Promise.all([run(p.host.openDb("drive-kept")), run(p.host.openDb("account"))]);
    assert.equal(p.files.size, 2);
    account.exec("CREATE TABLE a(x)");
    drive.exec("CREATE TABLE b(x)");
    assert.equal(p.files.size, 4);
    assert.equal(p.capacity(), Math.max(slots, 4));
    assert.deepEqual(p.requests, [2, 4]);
    assert.equal(p.peak(), 1);
    drive.close();
    account.close();
  });
}

test("reopening and deleting a database count existing files and pending journals once", async () => {
  const p = await poolWith(3, ["/other", "/a.sqlite3", "/a.sqlite3-journal"]);
  await run(p.host.openDb("a"));
  await run(p.host.openDb("a"));
  assert.equal(p.capacity(), 3);
  await run(p.host.openDb("b"));
  await run(p.host.openDb("b"));
  assert.equal(p.capacity(), 5);
  await run(p.host.deleteDb("b")); // No journal on disk yet.
  const c = await run(p.host.openDb("c"));
  c.exec("CREATE TABLE c(x)");
  await run(p.host.deleteDb("a"));
  await run(p.host.openDb("b"));
  assert.equal(p.capacity(), 5);
  assert.deepEqual([...p.files].sort(), ["/b.sqlite3", "/c.sqlite3", "/c.sqlite3-journal", "/other"]);
});

for (const failure of ["reserve", "open"]) {
  test(`a failed ${failure} keeps only the files it made and lets the next open proceed`, async () => {
    const p = await poolWith(2);
    p.pool.fail = failure;
    const failed = Promise.resolve().then(() => p.sqlite.open("/a"));
    const next = Promise.resolve().then(() => p.sqlite.open("/b"));
    const [one, two] = await Promise.allSettled([failed, next]);
    assert.equal(one.status, "rejected");
    assert.equal(one.reason, p.fault);
    assert.equal(two.status, "fulfilled");
    two.value.exec("CREATE TABLE b(x)");
    assert.equal(p.files.has("/a"), failure === "open");
    assert.equal(p.capacity(), failure === "open" ? 3 : 2);
  });
}

test("WasmSql normalizes BigInt cells to numbers and slackSaidRange heals legacy out-of-range timestamps", () => {
  let stepped = false;
  const db: WasmDb = {
    exec() {},
    changes: () => 0,
    close() {},
    prepare(): WasmStmt {
      const stmt: WasmStmt = {
        bind: () => stmt,
        step: () => {
          if (stepped) return false;
          stepped = true;
          return true;
        },
        get: (into) => {
          into.push(-2328031585866088448n, "ok", 42);
          return into;
        },
        reset: () => stmt,
        finalize() {},
      };
      return stmt;
    },
  };
  const wasm = new WasmSql(db);
  const rows = wasm.all("SELECT at, label, n FROM t");
  assert.equal(typeof rows[0]![0], "number");
  assert.equal(rows[0]![1], "ok");
  assert.equal(rows[0]![2], 42);
  wasm.close();

  // Simulate an existing DB with a legacy WeChat row whose `at` overflowed i64 / MAX_SAFE_INTEGER before the fix.
  const sqlite = new DatabaseSync(":memory:");
  const memSql = new NodeSql(sqlite, true);
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const derive = { tone: () => null, asks: () => false, state: () => null, watched: () => false };
  const account = new AccountDb("sub-wx", "acct-wx", memSql, runner, derive);
  const at0 = "2026-12-13T05:00:00.000Z";
  const at1 = "2026-12-13T05:01:37.520Z";
  const replyAt = "2026-12-13T05:01:38.500Z";
  account.putLog("transcript", "ws/st", "wx:u:t", [
    [0, { kind: "user", at: at0, text: '<message via="weixin" thread="u@im.wechat/u@im.wechat.r1" from="u@im.wechat" ts="1797142800000">\nold\n</message>' }],
    [1, { kind: "user", at: at1, text: '<message via="weixin" thread="u@im.wechat/u@im.wechat.r1" from="u@im.wechat" ts="7210348901234567890">\nhi\n</message>' }],
    [2, { kind: "tool_call", at: replyAt, callId: "c1", tool: "mcp__stillfail__chat_post", text: JSON.stringify({ to: "u@im.wechat/u@im.wechat.r1", text: "hey" }) }],
  ]);
  account.commitNow();
  // Overwrite row 0 with a huge positive ms*1000 timestamp (>= 1e13) and row 1 with a wrapped negative i64 timestamp.
  memSql.run("UPDATE slack_said SET at = ? WHERE station = 'ws/st' AND session = 'wx:u:t' AND i = 0", [1797142800000000]);
  memSql.run("UPDATE slack_said SET at = ? WHERE station = 'ws/st' AND session = 'wx:u:t' AND i = 1", [-2328031585866088448]);
  // Unwindowed read recovers all rows in order.
  const reopened = new AccountDb("sub-wx", "acct-wx", memSql, runner, derive);
  const said = reopened.slackSaidRange("ws/st", "wx:u:t");
  assert.deepEqual(said.map((s) => [s.i, s.at]), [[0, Date.parse(at0)], [1, Date.parse(at1)], [2, Date.parse(replyAt)]]);
  assert.doesNotThrow(() => [...said].sort((a, b) => a.at - b.at));
  // Windowed read [minAt, maxAt): recovers negative row 1 inside window, excludes huge-positive row 0 whose real at < minAt.
  const reopenedWin = new AccountDb("sub-wx", "acct-wx", memSql, runner, derive);
  const win = reopenedWin.slackSaidRange("ws/st", "wx:u:t", { minAt: Date.parse(at1) - 100, maxAt: Date.parse(replyAt) });
  assert.deepEqual(win.map((s) => [s.i, s.at]), [[1, Date.parse(at1)]]);
  // Windowed read [minAt, null): recovers negative row 1 and keeps reply row 2, still excludes row 0 (real at < minAt).
  const reopenedTail = new AccountDb("sub-wx", "acct-wx", memSql, runner, derive);
  const tail = reopenedTail.slackSaidRange("ws/st", "wx:u:t", { minAt: Date.parse(at1) - 100 });
  assert.deepEqual(tail.map((s) => [s.i, s.at]), [[1, Date.parse(at1)], [2, Date.parse(replyAt)]]);
  // Windowed read [null, maxAt): recovers huge-positive row 0 whose real at < maxAt.
  const reopenedHead = new AccountDb("sub-wx", "acct-wx", memSql, runner, derive);
  const head = reopenedHead.slackSaidRange("ws/st", "wx:u:t", { maxAt: Date.parse(at1) });
  assert.deepEqual(head.map((s) => [s.i, s.at]), [[0, Date.parse(at0)]]);
  sqlite.close();
});
