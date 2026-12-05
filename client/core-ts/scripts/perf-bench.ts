// CLI runner for the Connection / Loading / Power anti-regression benchmark suite.
// Usage:
//   pnpm --dir client/core-ts run bench
//   pnpm --dir client/core-ts run bench -- --json
import { runAllBenchmarks } from "../test/perf-suite-core.ts";

const asJson = process.argv.includes("--json");
const results = await runAllBenchmarks();

if (asJson) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
} else {
  console.log("| Pillar | Scenario | Metric | Value | Budget | Margin | Status |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of results) {
    for (const m of r.metrics) {
      const budgetStr = m.budget === null ? "info" : `${m.op} ${m.budget} ${m.unit}`;
      let margin = "-";
      if (m.budget !== null && m.budget > 0 && m.op === "<=") {
        const pct = Math.round(((m.budget - m.value) / m.budget) * 100);
        margin = `${pct >= 0 ? "+" : ""}${pct}%`;
      }
      const status = m.pass ? "PASS" : r.error && m.name === "error" ? `FAIL (${r.error.replace(/\|/g, "/").slice(0, 80)})` : "FAIL";
      console.log(
        `| ${r.pillar} | ${r.id} | ${m.name} | ${m.value} ${m.unit} | ${budgetStr} | ${margin} | ${status} |`,
      );
    }
  }
}

const failures = results.flatMap((r) => r.metrics.filter((m) => !m.pass).map((m) => `${r.id}.${m.name}`));
if (failures.length > 0) {
  console.error(`\nFAILED ${failures.length} budget(s): ${failures.join(", ")}`);
  process.exit(1);
}
