/// A value SQLite takes and gives: no BigInt (integers stay within 2^53), text, bytes, null.
export type SqlValue = null | number | string | Uint8Array;
export type SqlRow = SqlValue[];

/// One SQLite database, used synchronously by the core's thread: the host prepares each statement once and
/// keeps it. What fails throws a SqlError.
export interface Sql {
  /// Monotonic for writes that can change entry outside the log store, including raw SQL.
  readonly entryGeneration?: number;
  /// Statements without parameters, one after another.
  exec(sql: string): void;
  /// One statement; how many rows it changed.
  run(sql: string, params?: readonly SqlValue[]): number;
  /// One statement's rows, each its columns in order.
  all(sql: string, params?: readonly SqlValue[]): SqlRow[];
  close(): void;
  /// One read under `budget`, inside a transaction of the caller's too (SQLite never rolls a transaction back for an
  /// interrupted read). A host with no budgets (node:sqlite's) has none of these.
  allWithin?(budget: SqlBudget, sql: string, params?: readonly SqlValue[]): SqlWithin<SqlRow[]>;
  /// One write under `budget`, outside any transaction: refused inside one, which its interruption would roll back.
  runWithin?(budget: SqlBudget, sql: string, params?: readonly SqlValue[]): SqlWithin<number>;
  /// `fn` as a step of the caller's own under `budget` (`BEGIN IMMEDIATE`, `fn`, `COMMIT`), refused while another
  /// transaction is open. Out of its budget, the step rolled back whole and every statement `fn` asks after that throws
  /// `SqlOutOfBudget` till it returns.
  step?<T>(budget: SqlBudget, fn: () => T): SqlWithin<T>;
}

/// A budget (client/shell/src/sql_meter.rs): at most `steps` VM steps, `ms` milliseconds, and (`yield`) none while the
/// app's messages wait for the core (the web's host cannot tell: it has none).
export type SqlBudget = { steps?: number | undefined; ms?: number | undefined; yield?: boolean | undefined };
/// A budget that ran out: why, the steps it saw, how long it ran, the statement's fingerprint.
export type SqlPreempted = { by: "steps" | "ms" | "yield"; steps: number; ms: number; fp?: string | undefined };
/// How a call under a budget ended: done, out of its budget (what it wrote rolled back), or not run (`in_transaction`,
/// `step_open`).
export type SqlWithin<T> = { done: T } | { preempted: SqlPreempted } | { refused: string };
/// What one statement cost.
export type SqlCost = { steps: number; fullscan: number; sorts: number; autoindex: number; misses: number; us: number };
/// A fingerprint's sums since the meter was last taken: its time in µs, `hist` its calls by time (under 1 ms, 2, 4, …
/// 1024 ms, and the rest).
export type SqlMeterEntry = SqlCost & { fp: string; text: string; calls: number; stepsMax: number; usMax: number; preempted: number; hist: number[] };
export type SqlMeterTable = { entries: SqlMeterEntry[]; other: Omit<SqlMeterEntry, "fp" | "text"> };
export type SqlTurnTop = { top: { fp: string; text: string; calls: number; steps: number; us: number }[]; lost: boolean };

/// What SQLite said went wrong: `full` (no room left: the disk or the browser's quota), `busy` (another process holds
/// the database), `corrupt` (its file is damaged, or no database at all), or anything else.
export class SqlError extends Error {
  readonly kind: "full" | "busy" | "corrupt" | "other";
  constructor(message: string, kind: "full" | "busy" | "corrupt" | "other") {
    super(message);
    this.kind = kind;
  }
}

/// A statement asked inside a step that ran out of its budget (`Sql.step`): the step was rolled back.
export class SqlOutOfBudget extends SqlError {
  readonly preempted: SqlPreempted;
  constructor(preempted: SqlPreempted) {
    super(`out of its budget (${preempted.by})`, "other");
    this.preempted = preempted;
  }
}

/// SQLite's error as a SqlError, by its result code or its words.
export function sqlError(e: unknown): SqlError {
  if (e instanceof SqlError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const code = typeof (e as { errcode?: unknown })?.errcode === "number" ? (e as { errcode: number }).errcode : typeof (e as { resultCode?: unknown })?.resultCode === "number" ? (e as { resultCode: number }).resultCode : null;
  const primary = code === null ? null : code & 0xff;
  if (primary === 13 || /SQLITE_FULL|database or disk is full|quota/i.test(message)) return new SqlError(message, "full");
  if (primary === 5 || primary === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message)) return new SqlError(message, "busy");
  if (primary === 11 || primary === 26 || /SQLITE_CORRUPT|SQLITE_NOTADB|disk image is malformed|file is not a database/i.test(message)) return new SqlError(message, "corrupt");
  return new SqlError(message, "other");
}
