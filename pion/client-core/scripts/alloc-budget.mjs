// `core-alloc-gate`'s budgets file (`test/core-alloc-budget.txt`).
//
//   node pion/client-core/scripts/alloc-budget.mjs --check
//     the file is one sorted `<work>.<count> <n>` line for each of the 16 budgets, as `--write` makes it (no pionc)
//   PIONC=<pionc> node pion/client-core/scripts/alloc-budget.mjs --write [--keys json.rc,share.rc]
//     runs `test/core-alloc-gate.test.mjs` and writes what it counts over the budgets named (all when none): after a
//     conflict on the file, take main's and write again only the budgets the change moves
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BUDGET_FILE, formatBudget, parseBudget, parseBudgetArgs } from "../test/core-alloc-budget.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let args;
try {
  args = parseBudgetArgs(process.argv.slice(2));
} catch (e) {
  console.error(`alloc-budget: ${e.message}`);
  console.error("usage: alloc-budget.mjs --check | --write [--keys <work>.<count>,...]");
  process.exit(2);
}
if (args.mode === "check") {
  const text = fs.readFileSync(BUDGET_FILE, "utf8");
  if (formatBudget(parseBudget(text)) !== text) {
    console.error("alloc-budget: core-alloc-budget.txt is not as --write makes it");
    process.exit(1);
  }
  console.log("alloc-budget: ok");
} else {
  const keys = args.keys ? args.keys.join(",") : "all";
  execFileSync(process.execPath, ["--test", "pion/client-core/test/core-alloc-gate.test.mjs"], { cwd: repoRoot, stdio: "inherit", env: { ...process.env, ALLOC_GATE_WRITE: keys } });
  console.log(`alloc-budget: wrote ${keys}`);
}
