// An account's database on Node (node:sqlite): the desktop app's (hosts/node.ts) and the tests' (testing.ts). Each
// statement is prepared once and kept; rows come as arrays.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { type Sql, type SqlRow, type SqlValue, sqlError } from "../host.ts";
import { sqlTimed } from "../spent.ts";

export class NodeSql implements Sql {
  entryGeneration = 0;
  readonly db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #closed = false;
  /// What close does beyond closing (a test's database kept in memory is not closed).
  readonly #keep: boolean;

  constructor(db: DatabaseSync, keep = false) {
    this.db = db;
    this.#keep = keep;
  }

  /// A file, opened as the core uses it: one process at a time (locking_mode EXCLUSIVE: a second process finds it
  /// busy), a write-ahead log, a busy wait of 5 s set before the first statement.
  static file(path: string): NodeSql {
    const db = new DatabaseSync(path, { timeout: 5000 });
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    } catch (e) {
      db.close();
      throw sqlError(e);
    }
    return new NodeSql(db);
  }

  #prepare(sql: string): StatementSync {
    let s = this.#statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      s.setReturnArrays(true);
      this.#statements.set(sql, s);
    }
    return s;
  }

  exec(sql: string): void {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    try {
      sqlTimed(() => this.db.exec(sql), true);
    } catch (e) {
      throw sqlError(e);
    }
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    try {
      return sqlTimed(() => Number(this.#prepare(sql).run(...(params as SqlValue[])).changes), true);
    } catch (e) {
      throw sqlError(e);
    }
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    try {
      return sqlTimed(() => this.#prepare(sql).all(...(params as SqlValue[])) as unknown as SqlRow[], false);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code === "ERR_OUT_OF_RANGE") {
        // Legacy rows may hold 64-bit integers outside ±(2^53 - 1); read them as BigInt and convert to number to uphold SqlValue.
        try {
          return sqlTimed(() => {
            const s = this.db.prepare(sql);
            s.setReturnArrays(true);
            s.setReadBigInts(true);
            return (s.all(...(params as SqlValue[])) as unknown as unknown[][]).map((row) =>
              row.map((v) => (typeof v === "bigint" ? Number(v) : v)),
            ) as SqlRow[];
          }, false);
        } catch (fallbackErr) {
          throw sqlError(fallbackErr);
        }
      }
      throw sqlError(e);
    }
  }

  close(): void {
    if (this.#closed || this.#keep) return;
    this.#closed = true;
    this.#statements.clear();
    this.db.close();
  }
}
