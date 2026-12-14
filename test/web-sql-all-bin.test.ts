// `sql.all.bin` on the web's SQLite (web/src/core/wasm-sql.ts `BinFrame`, web/src/core/pion-shell.ts): the frame
// client/shell/src/sql.rs `binary_cell` writes, byte for byte, read back as pion/base/packages/sql/src/binary.pion
// `decode_rows` reads it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pionShell } from "../web/src/core/pion-shell.ts";
import { type WasmDb, WasmSql, wasmCapiOf, wellFormedUtf8 } from "../web/src/core/wasm-sql.ts";
import { SqlMeter } from "../web/src/core/sql-meter.ts";

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);

function fresh(): WasmSql {
  return new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, new SqlMeter());
}

type Cell = null | { i: bigint } | { f: number } | { t: number[] } | { b: number[] };

/// The frame as the native shell writes it, from cells typed by hand.
function expected(rows: Cell[][], cols: number): Uint8Array {
  const out: number[] = [0];
  const u32 = (n: number) => out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  u32(rows.length);
  u32(cols);
  for (const row of rows) {
    for (const c of row) {
      if (c === null) out.push(0);
      else if ("i" in c) {
        const v = new DataView(new ArrayBuffer(8));
        v.setBigInt64(0, c.i, true);
        out.push(1, ...new Uint8Array(v.buffer));
      } else if ("f" in c) {
        const v = new DataView(new ArrayBuffer(8));
        v.setFloat64(0, c.f, true);
        out.push(2, ...new Uint8Array(v.buffer));
      } else {
        const bytes = "t" in c ? c.t : c.b;
        out.push("t" in c ? 3 : 4);
        u32(bytes.length);
        out.push(...bytes);
      }
    }
  }
  return Uint8Array.from(out);
}

/// binary.pion `decode_rows`, line for line: refuses what it refuses.
function decode(raw: Uint8Array): (null | bigint | number | string | number[])[][] {
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const end = raw.length;
  if (end < 9 || raw[0] !== 0) throw new Error("invalid sql.all.bin response");
  const rows = v.getInt32(1, true);
  const cols = v.getInt32(5, true);
  if (rows < 0 || cols < 0 || (rows > 0 && (cols === 0 || rows > Math.floor((end - 9) / cols)))) throw new Error("invalid sql.all.bin response");
  const out: (null | bigint | number | string | number[])[][] = [];
  let pos = 9;
  for (let r = 0; r < rows; r++) {
    const row: (null | bigint | number | string | number[])[] = [];
    for (let c = 0; c < cols; c++) {
      if (pos >= end) throw new Error("invalid sql.all.bin response");
      const tag = raw[pos++];
      if (tag === 0) row.push(null);
      else if (tag === 1 || tag === 2) {
        if (end - pos < 8) throw new Error("invalid sql.all.bin response");
        row.push(tag === 1 ? v.getBigInt64(pos, true) : v.getFloat64(pos, true));
        pos += 8;
      } else if (tag === 3 || tag === 4) {
        if (end - pos < 4) throw new Error("invalid sql.all.bin response");
        const len = v.getInt32(pos, true);
        pos += 4;
        if (len < 0 || len > end - pos) throw new Error("invalid sql.all.bin response");
        const bytes = raw.subarray(pos, pos + len);
        row.push(tag === 3 ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : [...bytes]);
        pos += len;
      } else throw new Error("invalid sql.all.bin response");
    }
    out.push(row);
  }
  if (pos !== end) throw new Error("invalid sql.all.bin response");
  return out;
}

const utf8 = (s: string) => [...new TextEncoder().encode(s)];

test("the web's SQLite exports what sql.all.bin reads", () => {
  assert.ok(capi?.cells, "sqlite3_column_* and a WASM_BIGINT build");
  assert.ok(capi?.cacheWrites, "SQLITE_DBSTATUS_CACHE_WRITE");
  assert.equal(fresh().binRows, true);
  const bare = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb);
  assert.equal(bare.binRows, false);
  assert.throws(() => bare.allBin("SELECT 1"), /no operation sql\.all\.bin/);
});

test("every kind of cell is framed as the native shell frames it", () => {
  const sql = fresh();
  sql.exec("CREATE TABLE t(k INTEGER PRIMARY KEY, v)");
  const json = '{"say":"he said \\"hi\\"\\\\n","path":"C:\\\\x"}';
  const values: [unknown, Cell][] = [
    [null, null],
    [0, { i: 0n }],
    [-42, { i: -42n }],
    [Number.MAX_SAFE_INTEGER, { i: 9007199254740991n }],
    [1.5, { f: 1.5 }],
    [-0.25, { f: -0.25 }],
    [json, { t: utf8(json) }],
    ["表情 🧪👩‍💻", { t: utf8("表情 🧪👩‍💻") }],
    // (a lone surrogate leaves JavaScript as U+FFFD, as TextEncoder writes it)
    ["a\uD800b", { t: [0x61, 0xef, 0xbf, 0xbd, 0x62] }],
    ["", { t: [] }],
    [new Uint8Array([0, 1, 254, 255]), { b: [0, 1, 254, 255] }],
  ];
  for (const [i, [v]] of values.entries()) sql.run("INSERT INTO t VALUES (?, ?)", [i, v as never]);
  // Past 53 bits, an empty blob, infinities (not JSON: null, as the shell's), and text SQLite holds ill-formed.
  const more: [string, Cell][] = [
    ["9223372036854775807", { i: 9223372036854775807n }],
    ["-9223372036854775808", { i: -9223372036854775808n }],
    ["9007199254740993", { i: 9007199254740993n }],
    ["x''", { b: [] }],
    // (sqlite-wasm binds a whole JS number past int64 as 0: a literal stands for it)
    ["1e308", { f: 1e308 }],
    ["9e999", null],
    ["-9e999", null],
    ["CAST(x'61ff62' AS TEXT)", { t: [0x61, 0xef, 0xbf, 0xbd, 0x62] }],
    ["CAST(x'e282' AS TEXT)", { t: [0xef, 0xbf, 0xbd] }],
    ["CAST(x'eda080' AS TEXT)", { t: [0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd, 0xef, 0xbf, 0xbd] }],
    ["CAST(x'f4908080' AS TEXT)", { t: Array(4).fill([0xef, 0xbf, 0xbd]).flat() }],
    ["CAST(x'c0af' AS TEXT)", { t: Array(2).fill([0xef, 0xbf, 0xbd]).flat() }],
  ];
  for (const [i, [lit]] of more.entries()) sql.exec(`INSERT INTO t VALUES (${100 + i}, ${lit})`);
  const cells = [...values.map(([, c]) => c), ...more.map(([, c]) => c)];
  const keys = [...values.keys(), ...more.map((_, i) => 100 + i)];
  const frame = sql.allBin("SELECT k, v FROM t ORDER BY k");
  assert.deepEqual(frame, expected(cells.map((c, i) => [{ i: BigInt(keys[i]!) }, c]), 2));
  // What the core reads of it is what the JSON rows say, but for the integers past 53 bits that JSON rounds.
  const read = decode(frame).map(r => r.map(c => typeof c === "bigint" ? (c >= -(2n ** 53n) && c <= 2n ** 53n ? Number(c) : c) : c));
  const rows = sql.all("SELECT k, v FROM t ORDER BY k").map(r => r.map(c => c instanceof Uint8Array ? [...c] : c));
  for (const [i, row] of rows.entries()) {
    const big = typeof read[i]![1] === "bigint";
    const inf = typeof row[1] === "number" && !Number.isFinite(row[1]);
    if (big) assert.equal(Number(read[i]![1]), row[1]);
    else if (inf) assert.equal(read[i]![1], null);
    else assert.deepEqual(read[i], row);
  }
});

test("an empty result keeps its columns, a large one grows the frame", () => {
  const sql = fresh();
  sql.exec("CREATE TABLE t(a, b, c)");
  assert.deepEqual(sql.allBin("SELECT a, b, c FROM t"), expected([], 3));
  assert.deepEqual(sql.allBin("CREATE TABLE u(x)"), expected([], 0));
  const big = "x".repeat(9_000);
  for (let i = 0; i < 300; i++) sql.run("INSERT INTO t VALUES (?, ?, ?)", [i, big + i, i / 4]);
  const frame = sql.allBin("SELECT a, b, c FROM t ORDER BY a");
  assert.deepEqual(frame, expected(Array.from({ length: 300 }, (_, i) => [{ i: BigInt(i) }, { t: utf8(big + i) }, Number.isInteger(i / 4) ? { i: BigInt(i / 4) } : { f: i / 4 }]), 3));
  assert.equal(decode(frame).length, 300);
});

test("the UTF-8 check refuses exactly what Rust's from_utf8 refuses", () => {
  const ok = (bytes: number[]) => wellFormedUtf8(Uint8Array.from(bytes), 0, bytes.length);
  let fatal = 0;
  // Every one- and two-byte sequence, and three-byte ones over each lead: against the Encoding Standard's fatal decoder.
  const strict = new TextDecoder("utf-8", { fatal: true });
  const agree = (bytes: number[]) => {
    let want = true;
    try { strict.decode(Uint8Array.from(bytes)) } catch { want = false }
    if (ok(bytes) !== want) fatal++;
  };
  for (let a = 0; a < 256; a++) {
    agree([a]);
    for (let b = 0; b < 256; b++) {
      agree([a, b]);
      if (a >= 0xe0) for (const c of [0x00, 0x80, 0x9f, 0xa0, 0xbf, 0xc0]) agree([a, b, c]);
      if (a >= 0xf0) for (const c of [0x80, 0xbf]) agree([a, b, c, 0x80]);
    }
  }
  assert.equal(fatal, 0);
});

test("the shell answers sql.all.bin with the frame alone, its refusals and errors as JSON", () => {
  const memory = new WebAssembly.Memory({ initial: 4 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const length = () => new DataView(memory.buffer, 512, 8);
  const unused = (): never => { throw new Error("unexpected host operation") };
  const opened: WasmSql[] = [];
  const shell = pionShell({
    suspending: false, view, free: unused, alloc: () => 1024n,
    cstr(ptr) {
      const tail = new Uint8Array(memory.buffer, Number(ptr));
      return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
    },
    answer(bytes, out) {
      assert.equal(out, 512n);
      length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
      if (!bytes) return 0n;
      view(65536n, BigInt(bytes.length)).set(bytes);
      return 65536n;
    },
  }, "x", { get: unused, set: unused, delete: unused }, name => {
    if (name === "old") {
      // (a database with JSON rows alone, as one an older build opened)
      return { ...stub(), all: () => [[1]] };
    }
    const db = fresh();
    opened.push(db);
    return db as never;
  }, { totalCalls: 0, totalUs: 0, turn: unused, table: unused }, () => {});
  const sh = shell.imports;
  view(8n, 2n).set(new TextEncoder().encode("x\0"));
  assert.equal(sh.bsh_start(8n), 1);
  const raw = (op: string, args: unknown) => {
    const opBytes = new TextEncoder().encode(op + "\0");
    const argBytes = new TextEncoder().encode(JSON.stringify(args));
    view(64n, BigInt(opBytes.length)).set(opBytes);
    view(128n, BigInt(argBytes.length)).set(argBytes);
    const ptr = sh.bsh_ask(64n, 128n, BigInt(argBytes.length), 512n);
    return view(ptr as bigint, BigInt(length().getBigInt64(0, true))).slice();
  };
  const ask = (op: string, args: unknown) => JSON.parse(new TextDecoder().decode(raw(op, args)));

  assert.deepEqual(ask("sql.open", { name: "account" }), { value: { id: 1 } });
  assert.deepEqual(ask("sql.exec", { id: 1, sql: "CREATE TABLE t(a, b); INSERT INTO t VALUES (1, 'é'), (2, x'00ff')" }), { value: null });
  const frame = raw("sql.all.bin", { id: 1, sql: "SELECT a, b FROM t WHERE a >= ? ORDER BY a", params: [1] });
  assert.deepEqual(frame, expected([[{ i: 1n }, { t: utf8("é") }], [{ i: 2n }, { b: [0, 255] }]], 2));
  assert.deepEqual(decode(frame), [[1n, "é"], [2n, [0, 255]]]);
  // A blob parameter goes as JSON's array of bytes, as for sql.all.
  assert.deepEqual(decode(raw("sql.all.bin", { id: 1, sql: "SELECT ?", params: [[1, 2]] })), [[[1, 2]]]);
  // Under a budget, as sql.all: done gives the frame, a write's refusal inside another's transaction is JSON.
  assert.deepEqual(decode(raw("sql.all.bin", { id: 1, sql: "SELECT count(*) FROM t", budget: { steps: 100000 } })), [[2n]]);
  assert.deepEqual(ask("sql.all.bin", { id: 1, sql: "SELECT 1; SELECT 2", budget: { steps: 100000 } }), { refused: "multiple_statements" });
  assert.deepEqual(ask("sql.all.bin", { id: 1, sql: "SELECT 1", named: true }), { refused: "named" });
  assert.match(ask("sql.all.bin", { id: 1, sql: "SELECT nope FROM t" }).error, /no such column/);
  assert.deepEqual(ask("sql.all.bin", { id: 9, sql: "SELECT 1" }), { error: "Invalid database handle" });
  // An older database says what an old host says, so the core goes back to sql.all (sql.pion `read_rows`).
  assert.deepEqual(ask("sql.open", { name: "old" }), { value: { id: 2 } });
  assert.deepEqual(ask("sql.all.bin", { id: 2, sql: "SELECT 1" }), { error: "no operation sql.all.bin" });
  assert.deepEqual(ask("sql.all", { id: 2, sql: "SELECT 1" }), { value: [[1]] });
  sh.bsh_stop();
  assert.equal(opened.length, 1);
});

function stub() {
  return {
    beginStep: () => ({ done: null }),
    endStep: () => ({ steps: 0 }),
    stepPreempted: null,
    execWithin: () => ({ done: undefined }),
    exec() {},
    run: () => 1,
    all: () => [],
    runWithin: () => ({ done: 1 }),
    allWithin: () => ({ done: [] }),
    inTransaction: () => false,
    close() {},
  };
}

test("statements are kept once with their fingerprint, and writes naming entry move its generation", () => {
  const sql = fresh();
  sql.exec("CREATE TABLE entry(k PRIMARY KEY, v)");
  const g0 = sql.entryGeneration;
  sql.run("INSERT INTO entry VALUES (?, ?)", [1, "a"]);
  sql.run("INSERT INTO entry VALUES (?, ?)", [2, "b"]);
  assert.equal(sql.entryGeneration, g0 + 2);
  sql.all("SELECT v FROM entry");
  sql.allBin("SELECT v FROM entry");
  assert.equal(sql.entryGeneration, g0 + 2);
  sql.exec("CREATE TABLE other(x)");
  sql.run("INSERT INTO other VALUES (?)", [1]);
  assert.equal(sql.entryGeneration, g0 + 2);
  // More statements than are kept: the oldest are finalized and prepared again as they come back.
  for (let i = 0; i < 300; i++) sql.all(`SELECT ${i}, v FROM entry`);
  assert.deepEqual(sql.all("SELECT 0, v FROM entry ORDER BY k"), [[0, "a"], [0, "b"]]);
  const stats = sql.pageStats();
  assert.ok(stats && stats.writes >= 0 && stats.misses >= 0);
  sql.close();
});
