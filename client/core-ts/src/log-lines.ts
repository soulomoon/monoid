// A job's log a line at a time (the `jobLog` topic, jobs.ts `log`), each line with a number of its own that stays
// its own as the log grows: the topic's lines are keyed by it (collections.ts), so a line more goes out as that line,
// the first gone where the log was at its most a drop, the last written again a patch. The station gives no numbers:
// it sends its log's last lines whole each time the log grows (station/src/read/jobs.ts `tail`, 64 KB of its end at
// most), so they are given here, where the link keeps what it said last (station/link.ts `logKey`): by where the lines
// it says now overlap those it said before (`firstNumber`), the first line's number kept beside them (`Logged.from`).
import { type TermRun, terminalLines } from "./terminal.ts";

/// A line of a job's log as it goes out: its number (`n`) and its runs of one style.
export type LogLine = { n: number; runs: TermRun[] };

/// A job's log as the link's memory keeps it: as its station said it last, and the number its first line has.
export type Logged = { text: string; outputAt: unknown; from: number };

/// The latest few logs' lines as shown (terminal.ts), by their text: what numbers a log as it comes (`logged`) and what
/// shows it (jobs.ts `log`) work out each once.
const KEPT = 8;
const kept = new Map<string, TermRun[][]>();

/// `text`'s lines as a terminal shows them, each its runs (terminal.ts `terminalLines`); read-only, as kept.
export function linesOf(text: string): TermRun[][] {
  const had = kept.get(text);
  if (had !== undefined) {
    kept.delete(text);
    kept.set(text, had);
    return had;
  }
  const lines = terminalLines(text);
  kept.set(text, lines);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
  return lines;
}

const words = (line: TermRun[]) => line.map((r) => r.text).join("");
const key = (line: TermRun[]) => JSON.stringify(line);

/// Only the interior must match exactly. KMP leaves the longest prefix of next[1..] ending just before the
/// old last line. Its failure links enumerate all shorter such interiors, down to the empty one.
function matchingInteriors(was: TermRun[][], next: TermRun[][], size: number) {
  const pattern = new Array<string>(size);
  const failure = new Array<number>(size);
  const advance = (matched: number, line: TermRun[], value: string) => {
    for (;;) {
      if (line.length === next[matched + 1]!.length && value === pattern[matched]) return matched + 1;
      if (matched === 0) return 0;
      matched = failure[matched - 1]!;
    }
  };
  for (let i = 0; i < size; i++) {
    const line = next[i + 1]!;
    pattern[i] = key(line);
    failure[i] = i === 0 ? 0 : advance(failure[i - 1]!, line, pattern[i]!);
  }
  let matched = 0;
  for (let i = was.length - 1 - size; i < was.length - 1; i++) {
    const line = was[i]!;
    matched = advance(matched, line, key(line));
  }
  return { matched, failure };
}

/// The number the first of `next`'s lines has, given the lines said before of the same log (`old`, its first line's
/// number `from`; none: the first read). Where the old lines from some line on are the new ones' first, those keep
/// their numbers and the rest count on from them, the most of them kept that can be: one line each the same, but for
/// the first of the new, which may be what is left of the old one where the station's read begins inside it, and the
/// last of the old, which may have been written again (a progress bar's, \r) or finished since, and goes on with its
/// number; where all that overlaps is that last line, it is the same, or begun as it was. None overlapping (the log
/// begun again, or all of it new), the new lines are numbered on from the last old one.
export function firstNumber(old: { from: number; lines: TermRun[][] } | null, next: TermRun[][]): number {
  if (old === null) return 0;
  const was = old.lines;
  const n = was.length;
  let k = Math.min(n, next.length);
  if (k === 0) return old.from + n;
  const first = next[0]!;
  let head: string | undefined;
  let cut: string | undefined;
  let tried = false;
  let failure: number[] | undefined;
  while (k >= 2) {
    const i = n - k;
    const line = was[i]!;
    let ok = line.length === first.length && key(line) === (head ??= key(first));
    if (!ok) {
      cut ??= words(first).replace(/^�+/, "");
      ok = cut !== "" && words(line).endsWith(cut);
    }
    if (ok) {
      if (failure) return old.from + i;
      // Only index a second plausible start with at least two interior lines.
      if (tried && k >= 4) {
        const size = k - 2;
        const { matched, failure: links } = matchingInteriors(was, next, size);
        if (matched === size) return old.from + i;
        failure = links;
        k = matched + 2;
        continue;
      }
      let j = 1;
      while (j < k - 1 && was[i + j]!.length === next[j]!.length && key(was[i + j]!) === key(next[j]!)) j++;
      if (j === k - 1) return old.from + i;
      tried = true;
    }
    if (k === 2) break;
    k = failure ? failure[k - 3]! + 2 : k - 1;
  }
  // One line alone may have grown, but cannot be cut at its start.
  const last = was[n - 1]!;
  if (last.length === first.length && key(last) === (head ?? key(first))) return old.from + (n - 1);
  const prefix = words(last);
  return old.from + (prefix !== "" && words(first).startsWith(prefix) ? n - 1 : n);
}

/// What the link keeps of a job's log as its station says it now (`text`, `outputAt`), after what it kept of it before
/// (`was`: a `Logged`, one kept by a core before numbers, without its `from`, or none).
export function logged(was: unknown, text: string, outputAt: unknown): Logged {
  const before = was !== null && typeof was === "object" && typeof (was as Logged).text === "string" ? (was as Logged) : null;
  const old = before === null ? null : { from: typeof before.from === "number" ? before.from : 0, lines: linesOf(before.text) };
  return { text, outputAt, from: firstNumber(old, linesOf(text)) };
}
