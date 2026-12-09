// The Profile overview's 模型缓存 (views/model-cache.ts): the stations' cache statistic put together by model, however
// spelled, never across runtimes, over each span.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CACHE_ROWS_MOST, CACHE_SPAN, CACHE_TRENDS_MOST, modelCaches } from "../src/views/model-cache.ts";
import { mergePace } from "../src/station/sync.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 5, 18, 7, 33);
const H = Math.floor(NOW / HOUR);
const Q = Math.floor(NOW / 900_000);
const b = (at: number, runtime: string, model: string, o: Record<string, number> = {}) => ({
  at, runtime, model, totalIn: 1_000_000, cacheRead: 900_000, cont: 10, drop: 1, dropHot: 1, dropTtl: 0, dropSwitch: 0,
  expTok: 500_000, lostTok: 50_000, penaltyUsd: 0.25, ...o,
});
const field = (row: { n: number[] }, name: (typeof CACHE_SPAN)[number]) => row.n[CACHE_SPAN.indexOf(name)];

test("a model's spellings on stations are one row, its runtimes apart, each span of its own buckets", () => {
  const pace: Record<string, unknown> = {
    a: { cacheHours: [b(H, "claude", "claude-opus-5-5"), b(H - 30, "claude", "claude-opus-5-5"), b(H, "agy", "claude-opus-5-5", { cacheRead: 100_000 })],
      cacheQuarters: [b(Q, "claude", "claude-opus-5-5")] },
    b: { cacheHours: [b(H - 2, "claude", "anthropic/claude-opus-5.5", { penaltyUsd: 0.5 })] },
    gone: { cacheHours: [b(H, "codex", "gpt-6.2-sol")] },
  };
  const at = (span: "h6" | "h24" | "d7") => modelCaches(["a", "b"], (s) => pace[s], NOW, span).rows;
  const week = at("d7");
  assert.deepEqual(week.map((r) => [r.key, r.runtime]), [["claude/claude-opus-5-5", "claude"], ["agy/claude-opus-5-5", "agy"]]);
  assert.equal(field(week[0]!, "totalIn"), 3000, "three hours of both stations, in thousands");
  assert.equal(field(week[0]!, "hit"), 900);
  assert.equal(field(week[1]!, "hit"), 100, "the same model through Antigravity apart");
  assert.equal(field(week[0]!, "drop"), 100, "150,000 of 1,500,000 sent again: 10%");
  assert.equal(field(week[0]!, "penaltyUsd"), 1);
  assert.equal(field(at("h24")[0]!, "totalIn"), 2000, "the day leaves out the hour 30 back");
  assert.deepEqual(at("h6").map((r) => r.key), ["claude/claude-opus-5-5"], "the quarters said alone");
  assert.equal(week[0]!.trend.length, 56, "28 six-hour slots, 2 chars each");
  assert.equal(at("h24")[0]!.trend.length, 48, "24 hourly slots, 2 chars each");
  assert.match(week[0]!.trend, /^[.0-9A-Za-z_-]+$/);
  const weekDropSlots = week[0]!.drops.split(";");
  assert.equal(weekDropSlots.length, 28, "28 drop slots matching trend");
  assert.equal(weekDropSlots[27], "2,0,0", "H and H-2 fall in the same latest 6h slot");
  const dayDropSlots = at("h24")[0]!.drops.split(";");
  assert.equal(dayDropSlots.length, 24);
  assert.equal(dayDropSlots[23], "1,0,0", "H slot alone");
  assert.equal(dayDropSlots[21], "1,0,0", "H-2 slot alone");
  assert.equal(dayDropSlots[22], "", "H-1 had no drops");
});

test("a bucket without a price leaves its row's cost unknown; a row with no continuation no drop rate", () => {
  const pace = { a: { cacheHours: [b(H, "codex", "gpt-6.2-sol", { cont: 0, drop: 0, expTok: 0, lostTok: 0 }), b(H - 1, "codex", "gpt-6.2-sol"),
    { ...b(H - 2, "codex", "gpt-6.2-sol"), penaltyUsd: undefined }] } };
  const [row] = modelCaches(["a"], (s) => (pace as Record<string, unknown>)[s], NOW, "h24").rows;
  assert.equal(field(row!, "penaltyUsd"), -1);
  const [only] = modelCaches(["a"], () => ({ cacheHours: [b(H, "codex", "x", { expTok: 0, dropHot: 0, dropTtl: 0, dropSwitch: 0 })] }), NOW, "h24").rows;
  assert.equal(field(only!, "drop"), -1);
  assert.equal(only!.drops, "", "no drops across all slots emits empty string");
});

test("at most CACHE_ROWS_MOST rows, the first CACHE_TRENDS_MOST with their trend, most taken in first", () => {
  const list = Array.from({ length: CACHE_ROWS_MOST + 3 }, (_, i) => b(H, "claude", `m-${String(i).padStart(2, "0")}`, { totalIn: 1_000 * (i + 1) }));
  const { rows, hidden } = modelCaches(["a"], () => ({ cacheHours: list }), NOW, "d7");
  assert.equal(rows.length, CACHE_ROWS_MOST);
  assert.equal(hidden, 3, "the three more said as a count");
  assert.equal(rows[0]!.key, `claude/m-${CACHE_ROWS_MOST + 2}`);
  assert.equal(rows.filter((r) => r.trend !== "").length, CACHE_TRENDS_MOST);
});

test("the span's own use ranks: a new model first in the last 6 hours is never pushed out by the week's", () => {
  const old = Array.from({ length: CACHE_ROWS_MOST }, (_, i) => b(H - 48, "claude", `old-${String(i).padStart(2, "0")}`, { totalIn: 50_000_000 }));
  const lately = Array.from({ length: CACHE_ROWS_MOST }, (_, i) => b(Q - i % 4, "claude", `old-${String(i).padStart(2, "0")}`, { totalIn: 1_000 }));
  const pace = {
    a: {
      cacheHours: [...old, ...Array.from({ length: CACHE_ROWS_MOST }, (_, i) => b(H, "claude", `old-${String(i).padStart(2, "0")}`, { totalIn: 1_000 })),
        b(H, "claude", "new-model", { totalIn: 2_000_000 })],
      cacheQuarters: [...lately, b(Q, "claude", "new-model", { totalIn: 2_000_000 })],
    },
  };
  const six = modelCaches(["a"], (s) => (pace as Record<string, unknown>)[s], NOW, "h6");
  assert.equal(six.rows[0]!.key, "claude/new-model", "the 6 hours' most first");
  assert.equal(six.rows.length, CACHE_ROWS_MOST);
  assert.equal(six.hidden, 1);
  const week = modelCaches(["a"], (s) => (pace as Record<string, unknown>)[s], NOW, "d7");
  assert.notEqual(week.rows[0]!.key, "claude/new-model", "the week's most first over the week");
  assert.ok(week.rows.some((r) => r.key === "claude/new-model") || week.hidden > 0);
});

test("a station from before says no cache: none; a v2 delta keeps what it does not say again", () => {
  assert.deepEqual(modelCaches(["a"], () => ({ speedHours: [] }), NOW, "d7"), { rows: [], hidden: 0 });
  const cacheHours = [b(H, "claude", "claude-opus-5-5")];
  const prev = { nowAt: 1, fromHour: 1, profiles: {}, cacheHours, cacheQuarters: [] };
  const merged = mergePace(prev, { delta: true, base: "r1", rev: "r2", nowAt: 2, fromHour: 1, keep: [], profiles: {} }, "r1");
  assert.equal(merged.kind, "merged");
  if (merged.kind === "merged") assert.equal((merged.value as { cacheHours: unknown }).cacheHours, cacheHours, "kept by reference");
  const told = mergePace(prev, { delta: true, base: "r1", rev: "r3", nowAt: 2, fromHour: 1, keep: [], profiles: {}, cacheHours: [] }, "r1");
  if (told.kind === "merged") assert.deepEqual((told.value as { cacheHours: unknown }).cacheHours, []);
});

test("the app's fixture of the 模型缓存 is what the core makes (scripts/model-cache-fixture.ts)", async () => {
  const { readFileSync } = await import("node:fs");
  const { source } = await import("../scripts/model-cache-fixture.ts");
  const file = new URL("../../../pion/app/packages/settings/src/fixture_model_cache.pion", import.meta.url);
  assert.equal(readFileSync(file, "utf8"), source(), "run node client/core-ts/scripts/model-cache-fixture.ts");
});
