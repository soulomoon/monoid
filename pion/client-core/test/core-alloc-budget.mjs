// `core-alloc-gate`'s budgets (`core-alloc-budget.txt`): one `<work>.<count> <n>` line a budget, sorted by key, so two
// changes that move different budgets never touch one line and a conflict on one is solved by taking main's file and
// writing that budget again (`scripts/alloc-budget.mjs --write --keys …`).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUDGET_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "core-alloc-budget.txt");
export const WORKS = ["json", "present", "shape", "share"];
export const COUNTS = ["backing", "bytes", "count", "rc"];
export const KEYS = WORKS.flatMap((w) => COUNTS.map((c) => `${w}.${c}`)).sort();
const HEAD = "# core-alloc-gate's budgets (test/core-alloc-gate.test.mjs): one `<work>.<count> <n>` line each, sorted by key.\n"
  + "# Written by `node pion/client-core/scripts/alloc-budget.mjs --write [--keys k,...]`, never by hand.\n";

/// The file read as `{ work: { count, bytes, backing, rc } }`, refused unless it is exactly what `write` makes.
export function parseBudget(text) {
  const lines = text.split("\n").filter((l) => l !== "" && !l.startsWith("#"));
  const keys = lines.map((l) => l.split(" ")[0]);
  if (keys.join("\n") !== KEYS.join("\n")) throw new Error(`core-alloc-budget.txt: its keys must be ${KEYS.join(", ")}, once each, in that order: ${keys.join(", ")}`);
  const out = Object.fromEntries(WORKS.map((w) => [w, {}]));
  for (const l of lines) {
    const m = /^(\w+)\.(\w+) (\d+)$/.exec(l);
    const n = m ? Number(m[3]) : NaN;
    if (!m || !Number.isSafeInteger(n)) throw new Error(`core-alloc-budget.txt: not a \`<work>.<count> <n>\` line: ${l}`);
    out[m[1]][m[2]] = n;
  }
  return out;
}

export function formatBudget(budget) {
  return HEAD + KEYS.map((k) => { const [w, c] = k.split("."); return `${k} ${budget[w][c]}\n`; }).join("");
}

export const readBudget = () => parseBudget(fs.readFileSync(BUDGET_FILE, "utf8"));

/// `scripts/alloc-budget.mjs`'s arguments read one by one: `{ mode: "check" }` or `{ mode: "write", keys }` (`keys`
/// undefined for every budget). Anything else (no mode, both, an argument not known, `--keys` with no list or an
/// empty or unknown key, `--keys` with `--check`, a second `--keys`) is thrown, never taken as every budget.
export function parseBudgetArgs(argv) {
  let mode;
  let keys;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check" || a === "--write") {
      if (mode) throw new Error(`${a}: one of --check and --write, once`);
      mode = a.slice(2);
    } else if (a === "--keys" || a.startsWith("--keys=")) {
      if (keys !== undefined) throw new Error("--keys given twice");
      const list = a === "--keys" ? argv[++i] : a.slice("--keys=".length);
      if (list === undefined || list === "" || list.startsWith("--")) throw new Error("--keys needs a list: --keys <work>.<count>,...");
      keys = list.split(",");
      const bad = keys.filter((k) => !KEYS.includes(k));
      if (bad.length) throw new Error(`--keys: no budget ${bad.map((k) => JSON.stringify(k)).join(", ")}`);
    } else {
      throw new Error(`not an argument: ${a}`);
    }
  }
  if (!mode) throw new Error("--check or --write");
  if (mode === "check" && keys !== undefined) throw new Error("--keys goes with --write");
  return mode === "check" ? { mode } : { mode, keys };
}

/// What was counted written over the budgets `keys` names (every budget when none), the rest left as they are.
export function writeBudget(seen, keys = KEYS) {
  const unknown = keys.filter((k) => !KEYS.includes(k));
  if (unknown.length) throw new Error(`core-alloc-budget.txt has no ${unknown.join(", ")}`);
  const budget = readBudget();
  for (const k of keys) { const [w, c] = k.split("."); budget[w][c] = seen[w][c]; }
  fs.writeFileSync(BUDGET_FILE, formatBudget(budget));
}
