// Deterministic anti-regression budget gate for Connection, Loading, and Power/Battery.
// Asserts virtual-clock latency, request/SQL/wakeup counts, and production telemetry attributes.
import assert from "node:assert/strict";
import { suite, test } from "node:test";
import {
  benchConnColdDeadPrimary,
  benchConnLongWakeHalfOpen,
  benchConnMultiStationWakeStorm,
  benchConnWedgedMainRebind,
  benchLoadColdStartMultiAccount,
  benchLoadWakeHttpFanout,
  benchPowerSteadyIdleBudget,
  benchPowerZeroLinkZeroTimers,
  type BenchResult,
} from "./perf-suite-core.ts";

function assertBudgets(res: BenchResult): void {
  const failed = res.metrics.filter((m) => !m.pass);
  assert.equal(
    failed.length,
    0,
    `${res.id} failed budgets: ${failed.map((m) => `${m.name}=${m.value}${m.unit} (budget ${m.op} ${m.budget}${m.unit})`).join(", ")}`,
  );
}

suite("perf-budget", { concurrency: true }, () => {
  test("conn.cold_dead_primary", async () => assertBudgets(await benchConnColdDeadPrimary()));
  test("conn.long_wake_half_open_main", async () => assertBudgets(await benchConnLongWakeHalfOpen()));
  test("conn.wedged_main_rebind", async () => assertBudgets(await benchConnWedgedMainRebind()));
  test("conn.multi_station_wake_storm", async () => assertBudgets(await benchConnMultiStationWakeStorm()));
  test("load.cold_start_multi_account", async () => assertBudgets(await benchLoadColdStartMultiAccount()));
  test("load.wake_http_fanout", async () => assertBudgets(await benchLoadWakeHttpFanout()));
  test("power.steady_idle_wakeup_budget", async () => assertBudgets(await benchPowerSteadyIdleBudget()));
  test("power.zero_link_zero_timers", async () => assertBudgets(await benchPowerZeroLinkZeroTimers()));
});
