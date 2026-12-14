// Where the core's time goes, by what took it: the parts of making a view counted as they run, so a page that waited
// says what of its wait went where (store.ts `chat.open`). A count only: nothing reads it to decide.

/// Milliseconds spent on each part since the core started.
export const spent: Record<string, number> = {};

let clock: () => number = () => 0;

/// The clock the parts are timed by (the host's monotonic one), set as the core starts.
export function spentClock(now: () => number): void {
  clock = now;
}

/// `f`, its time counted as `part`'s (a part inside another is counted in both); in the turn under way, its own time:
/// what of it no part inside it took (`turnTop`).
export function timed<T>(part: string, f: () => T): T {
  const from = clock();
  try {
    return f();
  } finally {
    const to = clock();
    spent[part] = (spent[part] ?? 0) + to - from;
    turnNote(part, from, to);
  }
}

/// The turn of the core's thread under way (store.ts `heldTurn`, 1:1 with pion/client-core core_runtime's
/// `CoreSteps::turn_note`): each part's own ms (its span less the parts that ended inside it, taken off a stack of the
/// parts ended but not yet taken in by one around them), its statements (how many and the ms they held it: the host's
/// own encoding and its answer within them) and what the host had run as the first of them went. Begun again as each
/// turn begins.
const turnParts = new Map<string, number>();
const turnStack: { from: number; to: number }[] = [];
/// Every statement asked of the host so far (`exec`, `run`, `all`), how many and the ms they held the core, the writes
/// apart: only ever growing, each reader taking what they grew by (as the Pion core's shell tally, `sql::statements`).
export const sqlTotals = { calls: 0, ms: 0, writeCalls: 0, writeMs: 0 };
let turnFrom = { calls: 0, ms: 0 };
let turnMarked = false;
let sqliteFrom: number | null = null;
let cpuFrom: number | null = null;

/// The parts a turn counts apart (`TURN_NAMES_MOST` in core_steps.pion); parts of more names are counted together.
const TURN_PARTS_MOST = 64;
let turnUnnamed = 0;

/// What the host's databases ran so far, in µs (`Host.sqlTotal`), read as a turn's first statement goes.
let sqliteSoFar: () => number | null = () => null;
/// The core thread's CPU time so far, in µs (null or negative when unavailable).
let threadCpuSoFar: () => number | null = () => null;

/// How the host says what its databases ran so far, set as the core starts.
export function sqliteTotalBy(f: () => number | null): void {
  sqliteSoFar = f;
}

/// How the host says the core thread's CPU time so far in µs, set as the core starts.
export function threadCpuBy(f: () => number | null): void {
  threadCpuSoFar = f;
}

function turnNote(part: string, from: number, to: number): void {
  // (outside a turn, nothing kept: background work between turns is no turn's)
  if (depth === 0) return;
  let inside = 0;
  while (turnStack.length > 0 && turnStack[turnStack.length - 1]!.from >= from) {
    const done = turnStack.pop()!;
    inside += done.to - done.from;
  }
  turnStack.push({ from, to });
  const own = to - from - inside;
  if (own <= 0) return;
  const had = turnParts.get(part);
  if (had !== undefined) turnParts.set(part, had + own);
  else if (turnParts.size >= TURN_PARTS_MOST) turnUnnamed += own;
  else turnParts.set(part, own);
}

/// How many turns are under way, one inside another (a flush run while a message is taken): the outermost counts.
let depth = 0;

/// A turn of the core's thread begins: its parts and statements counted from here (a few fields set), unless one is
/// under way already, whose count this one's adds to. Each ends with `turnEnd`.
export function turnBegin(): void {
  if (depth++ > 0) return;
  turnParts.clear();
  turnStack.length = 0;
  turnUnnamed = 0;
  turnFrom = { calls: sqlTotals.calls, ms: sqlTotals.ms };
  turnMarked = false;
  sqliteFrom = null;
  cpuFrom = threadCpuSoFar();
}

/// A turn begun with `turnBegin` ended.
export function turnEnd(): void {
  if (depth > 0) depth--;
}

/// A statement asked of the host that held the core `ms`, a write or not (the first of a turn asks the host what it ran
/// so far: `sqlTimed` before the statement goes, the web's, run in the worker, before it is counted).
export function sqlCounted(ms: number, write: boolean): void {
  sqlMark();
  sqlTotals.calls++;
  sqlTotals.ms += ms;
  if (write) {
    sqlTotals.writeCalls++;
    sqlTotals.writeMs += ms;
  }
}

/// `f`, a statement asked of the host, counted (`sqlCounted`).
export function sqlTimed<T>(f: () => T, write: boolean): T {
  sqlMark();
  const from = clock();
  try {
    return f();
  } finally {
    sqlCounted(clock() - from, write);
  }
}

function sqlMark(): void {
  if (turnMarked || depth === 0) return;
  turnMarked = true;
  sqliteFrom = sqliteSoFar();
}

/// The statements of the turn under way: how many, and the ms they held it.
export function turnSql(): { calls: number; ms: number } {
  return { calls: sqlTotals.calls - turnFrom.calls, ms: sqlTotals.ms - turnFrom.ms };
}

/// The µs SQLite took for the turn's statements: what the host ran so far now less as its first went, none where it
/// asked none or the host cannot say.
export function turnSqliteUs(): number | null {
  if (sqliteFrom === null) return null;
  const now = sqliteSoFar();
  return now === null ? null : now - sqliteFrom;
}

/// The µs of thread CPU time the turn under way took: null when unavailable or non-monotonic.
export function turnCpuUs(): number | null {
  if (cpuFrom === null || cpuFrom < 0) return null;
  const now = threadCpuSoFar();
  return now === null || now < cpuFrom ? null : now - cpuFrom;
}

/// The parts of the turn under way as `core.held` says them (`[{step, ms}]`): the `most` that took longest, then `other`
/// (the parts after them), then `rest`: what of the turn's `heldMs` no part took.
export function turnTop(heldMs: number, most: number): { step: string; ms: number }[] {
  const list = [...turnParts].map(([step, ms]) => ({ step, ms }));
  list.sort((a, b) => b.ms - a.ms);
  // (a part under a millisecond is no top one: counted in `other`)
  const shown = list.filter((e) => e.ms >= 1).slice(0, most);
  const top = shown.map(({ step, ms }) => ({ step, ms: Math.floor(ms) }));
  const other = turnUnnamed + list.reduce((n, e) => n + e.ms, 0) - shown.reduce((n, e) => n + e.ms, 0);
  if (other >= 1) top.push({ step: "other", ms: Math.floor(other) });
  const rest = heldMs - turnUnnamed - list.reduce((n, e) => n + e.ms, 0);
  if (rest >= 1) top.push({ step: "rest", ms: Math.floor(rest) });
  return top;
}

/// What was spent on each part since `then` (a copy of `spent` taken before), the parts that took any.
export function spentSince(then: Record<string, number>): [string, number][] {
  return Object.entries(spent).flatMap(([part, ms]) => {
    const d = ms - (then[part] ?? 0);
    return d >= 0.5 ? [[part, d] as [string, number]] : [];
  });
}
