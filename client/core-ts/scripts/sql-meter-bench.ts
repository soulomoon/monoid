// What the meter and an armed budget cost a statement on the web's host (src/hosts/wasm-sql.ts), against the same
// statements run as before the meter (`Before`: the host's statement cache and nothing else), on SQLite's official WASM
// build: a point read, a 100-row range read (a tenth as many) and an insert, N a round, in the process's CPU time
// (`process.cpuUsage`), ns a statement. Their parameters are made before they are timed, and the modes take turns every
// BATCH statements, so a machine's load drifting meanwhile weighs on each alike (forwards, then backwards: a place in
// the turn too); each mode's ns is the median of ROUNDS rounds. A tool to run by hand; no check asserts on it.
//   node client/core-ts/scripts/sql-meter-bench.ts
import type { SqlRow, SqlValue } from "../src/host.ts";
import { type WasmDb, type WasmStmt, WasmSql, wasmCapiOf } from "../src/hosts/wasm-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";

const N = 100_000;
const ROUNDS = 9;
const BATCH = 500;

/// What `process.cpuUsage` counted since `from`, in ns.
const cpuSince = (from: NodeJS.CpuUsage): number => {
  const d = process.cpuUsage(from);
  return (d.user + d.system) * 1000;
};
/// The modes' order for the `k`th turn: forwards, then backwards.
const turnOrder = (modes: number, k: number): number[] => {
  const order = Array.from({ length: modes }, (_, m) => m);
  return k % 2 === 0 ? order : order.reverse();
};
const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1]!;

/// The host's statements as they ran before the meter.
class Before {
  readonly #db: WasmDb;
  readonly #statements = new Map<string, WasmStmt>();
  constructor(db: WasmDb) {
    this.#db = db;
  }
  #prepare(sql: string): WasmStmt {
    let s = this.#statements.get(sql);
    if (s) {
      this.#statements.delete(sql);
      this.#statements.set(sql, s);
      return s;
    }
    s = this.#db.prepare(sql);
    this.#statements.set(sql, s);
    return s;
  }
  run(sql: string, params: readonly SqlValue[]): number {
    const s = this.#prepare(sql);
    try {
      s.bind(params);
      s.step();
      return this.#db.changes();
    } finally {
      s.reset(true);
    }
  }
  all(sql: string, params: readonly SqlValue[]): SqlRow[] {
    const s = this.#prepare(sql);
    const rows: SqlRow[] = [];
    try {
      s.bind(params);
      while (s.step()) rows.push(s.get([]) as SqlRow);
      return rows;
    } finally {
      s.reset(true);
    }
  }
}

const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);
const open = () => {
  const db = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb;
  db.exec("CREATE TABLE t (k TEXT PRIMARY KEY, n INTEGER)");
  db.exec("BEGIN");
  const s = db.prepare("INSERT INTO t VALUES (?, ?)");
  for (let i = 0; i < 10_000; i++) {
    s.bind([`k${String(i).padStart(5, "0")}`, i]);
    s.step();
    s.reset(true);
  }
  s.finalize();
  db.exec("COMMIT");
  return db;
};

type Case = [name: string, write: boolean, sql: string, params: (i: number) => SqlValue[], n: number];
const cases: Case[] = [
  ["point read", false, "SELECT k, n FROM t WHERE k = ?", (i) => [`k${String(i % 10_000).padStart(5, "0")}`], N],
  ["100-row range", false, "SELECT k, n FROM t WHERE k >= ? ORDER BY k LIMIT 100", (i) => [`k${String(i % 9_000).padStart(5, "0")}`], N / 10],
  ["insert", true, "INSERT OR REPLACE INTO t VALUES (?, ?)", (i) => [`w${String(i % 5_000).padStart(5, "0")}`, i], N],
];
const budget = { steps: 1_000_000_000, ms: 600_000 };

for (const [name, write, sql, params, n] of cases) {
  // (both on one database, each with statements of its own: where the database sits in the module's memory weighs on
  // a statement as much as the meter does, so the two modes share it)
  const db = open();
  const before = new Before(db);
  const metered = new WasmSql(db, capi, new SqlMeter());
  const asked = Array.from({ length: n }, (_, i) => params(i));
  const modes: [string, (p: SqlValue[]) => unknown][] = [
    ["before", (p) => (write ? before.run(sql, p) : before.all(sql, p))],
    ["metered", (p) => (write ? metered.run(sql, p) : metered.all(sql, p))],
    ["metered+budget", (p) => (write ? metered.runWithin!(budget, sql, p) : metered.allWithin!(budget, sql, p))],
  ];
  const rounds: number[][] = modes.map(() => []);
  for (let r = 0; r < ROUNDS; r++) {
    const ns = modes.map(() => 0);
    for (let from = 0; from < n; from += BATCH) {
      const to = Math.min(n, from + BATCH);
      // (in turn forwards, then backwards: a place in the turn weighs on each mode alike)
      for (const m of turnOrder(modes.length, from / BATCH)) {
        const t = process.cpuUsage();
        for (let i = from; i < to; i++) modes[m]![1](asked[i]!);
        ns[m]! += cpuSince(t);
      }
    }
    ns.forEach((v, m) => rounds[m]!.push(v / n));
  }
  const medians = rounds.map(median);
  const base = medians[0]!;
  const out = modes.map(([mode], m) => {
    const ns = Math.round(medians[m]!);
    if (m === 0) return `${mode} ${ns} ns`;
    const d = ns - Math.round(base);
    return `${mode} ${ns} ns (${d >= 0 ? "+" : ""}${d} ns, ${d >= 0 ? "+" : ""}${((d * 100) / base).toFixed(1)}%)`;
  });
  console.log(`BENCH web ${name} x${n} x${ROUNDS}: ${out.join(" | ")}`);
}

// A chat opened, as the client core read it on the real-size workspace (test/cold-open.test.ts with
// `COLD_OPEN_TRACE=<dir>`), replayed: each database the trace read loaded whole into the WASM build's memory (the
// browser's would be OPFS: none in Node), its statements before the meter and metered in turn every replay.
//   SQL_OPEN_TRACE=<dir> node client/core-ts/scripts/sql-meter-bench.ts
const traceDir = process.env.SQL_OPEN_TRACE;
if (traceDir) {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  type Read = { db: string; sql: string; params: SqlValue[] };
  const read = JSON.parse(readFileSync(join(traceDir, "open.json"), "utf8")) as Read[];
  const REPLAYS = 2_000;
  const load = (name: string) => {
    const bytes = new Uint8Array(readFileSync(join(traceDir, `${name}.db`)));
    // (a write-ahead log's file read as one with none: the header's read and write versions back to 1)
    bytes[18] = 1;
    bytes[19] = 1;
    const db = new sqlite3.oo1.DB(":memory:") as unknown as WasmDb & { pointer: number };
    const p = sqlite3.wasm.allocFromTypedArray(bytes);
    const rc = sqlite3.capi.sqlite3_deserialize(db.pointer, "main", p, bytes.length, bytes.length, 1 | 2);
    if (rc !== 0) throw new Error(`deserialize ${name}: ${rc}`);
    return db;
  };
  const names = [...new Set(read.map((r) => r.db))];
  const dbs = new Map(names.map((n) => [n, load(n)]));
  const before = new Map(names.map((n) => [n, new Before(dbs.get(n)!)]));
  const metered = new Map(names.map((n) => [n, new WasmSql(dbs.get(n)!, capi, new SqlMeter())]));
  const modes: [string, () => void][] = [
    ["before", () => { for (const r of read) before.get(r.db)!.all(r.sql, r.params); }],
    ["metered", () => { for (const r of read) metered.get(r.db)!.all(r.sql, r.params); }],
  ];
  // (the two in turn every replay, each round's ns a replay summed over its replays, the median of the rounds)
  const rounds: number[][] = modes.map(() => []);
  for (let round = 0; round < ROUNDS; round++) {
    const ns = modes.map(() => 0);
    for (let i = 0; i < REPLAYS; i++) {
      for (const m of turnOrder(modes.length, i)) {
        const t = process.cpuUsage();
        modes[m]![1]();
        ns[m]! += cpuSince(t);
      }
    }
    ns.forEach((v, m) => rounds[m]!.push(v / REPLAYS));
  }
  const medians = rounds.map(median);
  const [b, m] = [Math.round(medians[0]!), Math.round(medians[1]!)];
  console.log(`BENCH web chat open (${read.length} statements, in memory) x${REPLAYS} x${ROUNDS}: before ${b} ns | metered ${m} ns (${m - b >= 0 ? "+" : ""}${m - b} ns, ${(((m - b) * 100) / b).toFixed(2)}%, ${Math.round((m - b) / Math.max(1, read.length))} ns a statement)`);
}
