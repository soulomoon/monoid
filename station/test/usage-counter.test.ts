// The usage counter (src/usage/counter.ts, its reads the reader's): the Rust station's usage/tests.rs ported, the
// push-driven reads, and (when a copy of a real station is at $USAGE_WORK, default /tmp/usage-work) what it records
// against what the Rust recorded. Each store is a file, as the program writes there; how a runtime's lines are read
// into calls and a transcript read in parts are the TypeScript reference's (test/usage-counter-reference.ts).
import type { Clock } from "effect";
import assert from "node:assert/strict";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { SEGMENT } from "./reference/packed.ts";
import { cost, price, priceTable, sessionUsage, usageNow } from "./reference/usage.ts";
import { tr } from "../src/ops/i18n.ts";
import { packFile } from "../src/sessions/archive.ts";
import { iso, parseIso, rememberCodexRollout } from "./reference/transcript.ts";
import { type StoreChange, type UsageGroup, Store, newMessage } from "../src/store/store.ts";
import { AUTOMATED_PERSON } from "../src/store/rows.ts";
import { installCompactUsage } from "../src/store/usage-compact.ts";
import { retireUsageIndexes } from "./reference/backfill/usage-retire.ts";
import { UsageCounter } from "../src/usage/counter.ts";
import { type CallState, AGY_MAX_ID_BYTES, AGY_MAX_SPEED_BYTES, AGY_MAX_TOOLS, AGY_MAX_TPS, AGY_MAX_USAGES, GEN_MOST, callsOf, claudeFiles, claudeProject, readFrom, speedOf, speedText } from "./usage-counter-reference.ts";
import type { ContextCall, UsageCall, UsageFor } from "../src/store/usage.ts";
import { keepUsage } from "../src/usage/module.ts";
import { testClock } from "./hub-fakes.ts";

const dirs: string[] = [];
const stores: Store[] = [];
const counters: UsageCounter[] = [];
after(async () => {
  for (const c of counters) await c.stop();
  for (const s of stores) {
    try {
      s.close();
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempdir(): string {
  const d = mkdtempSync(join(tmpdir(), "usage-test-"));
  dirs.push(d);
  return d;
}

const claudeLine = (id: string, at: number, model: string, usage: unknown) =>
  JSON.stringify({ type: "assistant", timestamp: iso(at), isSidechain: false, message: { id, model, usage } });

const usage = (input: number, read: number, short: number, long: number, output: number) => ({
  input_tokens: input,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: short + long,
  cache_creation: { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long },
  output_tokens: output,
});

const fresh = (): CallState => ({ model: null, codexId: null });

test("a Claude response written as several lines counts once, with its cache split by how long and the context it sent", () => {
  const text = [
    claudeLine("m1", 1000, "claude-opus-5-5", usage(2, 100, 0, 50, 10)),
    claudeLine("m1", 1001, "claude-opus-5-5", usage(2, 100, 0, 50, 30)),
    JSON.stringify({ type: "user", message: { content: "usage" } }),
    claudeLine("m2", 2000, "<synthetic>", usage(0, 0, 0, 0, 0)),
    claudeLine("m3", 3000, "claude-sonnet-5-5", { input_tokens: 5, cache_creation_input_tokens: 7, output_tokens: 1, speed: "fast" }),
    // A subagent's prompt is not the session's context.
    JSON.stringify({ type: "assistant", timestamp: iso(4000), isSidechain: true, message: { id: "m4", model: "claude-haiku-4-5", usage: usage(9, 0, 0, 0, 1) } }),
  ].join("\n");
  const calls = callsOf("claude", text, false, fresh());
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], {
    id: "m1", at: 1000, model: "claude-opus-5-5", subagent: false, fast: false, input: 2, cacheRead: 100, cacheWrite: 0, cacheWriteLong: 50, output: 30,
    calls: 1, context: 152, window: null, genMs: 0,
  });
  // Without the split, what was written to the cache is taken as written for five minutes.
  assert.deepEqual([calls[1]!.cacheWrite, calls[1]!.cacheWriteLong, calls[1]!.fast, calls[1]!.context], [7, 0, true, 12]);
  assert.deepEqual([calls[2]!.subagent, calls[2]!.context], [true, null]);
});

test("Codex calls are its token counts, told once each, with the model its turn named", () => {
  const count = (total: number, input: number, cached: number, output: number) =>
    JSON.stringify({
      timestamp: iso(5000), type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output }, model_context_window: 258000 } },
    });
  const text = [
    JSON.stringify({ timestamp: iso(4000), type: "session_meta", payload: { id: "th1", cwd: "/w" } }),
    JSON.stringify({ timestamp: iso(4000), type: "turn_context", payload: { model: "gpt-6" } }),
    count(120, 100, 60, 20),
    // The same count again, told with the rate limits.
    count(120, 100, 60, 20),
    JSON.stringify({ timestamp: iso(5000), type: "event_msg", payload: { type: "token_count", info: null } }),
    count(200, 70, 10, 10),
  ].join("\n");
  const state = fresh();
  const calls = callsOf("codex", text, false, state);
  assert.deepEqual(calls.map((c) => c.id), ["codex:th1:120", "codex:th1:120", "codex:th1:200"], "repeats are left to the store, which keeps one");
  assert.deepEqual([calls[0]!.input, calls[0]!.cacheRead, calls[0]!.output, calls[0]!.model], [40, 60, 20, "gpt-6"]);
  // What it sent (its input has what was cached in it) is the context, of the window it says.
  assert.deepEqual([calls[2]!.context, calls[2]!.window], [70, 258000]);
  assert.equal(state.model, "gpt-6");
});

test("a Claude call's time is from the line that asked to its last block, its response read in two parts too", () => {
  const asked = (at: number) => JSON.stringify({ parentUuid: "p", isSidechain: false, type: "user", message: { role: "user", content: [{ type: "tool_result", content: "x" }] }, timestamp: iso(at) });
  const state = fresh();
  // Asked, read; the response comes in the next read, a tool's result between its blocks (its tool run while it streamed).
  assert.deepEqual(callsOf("claude", [asked(1000)].join("\n"), false, state), []);
  const calls = callsOf("claude", [
    claudeLine("m1", 3000, "claude-opus-5-5", usage(2, 100, 0, 0, 10)),
    asked(3500),
    claudeLine("m1", 5000, "claude-opus-5-5", usage(2, 100, 0, 0, 30)),
    // A request sent is when it was asked, where Claude Code writes it.
    JSON.stringify({ type: "api-request", sessionId: "s", id: "r", timestamp: iso(6000) }),
    claudeLine("m2", 8000, "claude-opus-5-5", usage(2, 100, 0, 0, 5)),
    JSON.stringify({ type: "assistant", timestamp: iso(9000), isSidechain: true, message: { id: "m3", model: "claude-haiku-4-5", usage: usage(1, 0, 0, 0, 1) } }),
  ].join("\n"), false, state);
  assert.deepEqual(calls.map((c) => [c.id, c.output, c.genMs]), [["m1", 30, 4000], ["m2", 5, 2000], ["m3", 1, 0]]);
  // What a read leaves of it is kept with the transcript's place for the next.
  assert.deepEqual(speedOf(speedText(state.speed!)), state.speed);
  // A pause longer than a call takes alone is none's.
  const late = fresh();
  assert.deepEqual(callsOf("claude", [asked(0), claudeLine("m9", GEN_MOST + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))].join("\n"), false, late).map((c) => c.genMs), [0]);
});

test("a Codex call's time is from what asked it to the last item it wrote before its token count", () => {
  const line = (at: number, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: iso(at), type, payload });
  const count = (at: number, total: number, output: number) => line(at, "event_msg", {
    type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: output } },
  });
  const state = fresh();
  const first = callsOf("codex", [
    line(1000, "event_msg", { type: "task_started" }),
    line(1001, "response_item", { type: "message", role: "user", content: [] }),
    line(2000, "response_item", { type: "reasoning", summary: [] }),
    line(4000, "response_item", { type: "custom_tool_call", name: "exec" }),
  ].join("\n"), false, state);
  assert.deepEqual(first, []);
  const calls = callsOf("codex", [
    line(4500, "response_item", { type: "custom_tool_call_output", output: "ok" }),
    count(4600, 100, 30),
    count(4600, 100, 30),
    line(6000, "response_item", { type: "message", role: "assistant", content: [] }),
    line(7600, "response_item", { type: "function_call", name: "f" }),
    line(8000, "response_item", { type: "function_call_output", output: "ok" }),
    count(8100, 200, 40),
  ].join("\n"), false, state);
  assert.deepEqual(calls.map((c) => [c.id, c.genMs]), [["codex::100", 3000], ["codex::100", 0], ["codex::200", 3000]]);
});

test("an Antigravity call's time is settled at turn end minus the union of tool intervals, across chunks, steering, and crossing tools", () => {
  const user = (time: number, steered = false) => JSON.stringify(steered ? { type: "user", steered: true, time } : { type: "user", time });
  const tool = (startedAt: number, time: number) => JSON.stringify({ type: "tool", startedAt, time });
  const agyUsage = (run: string, time: number, outputTokens: number) =>
    JSON.stringify({ type: "usage", run, time, model: "gemini-4-neon", calls: 1, usage: { inputTokens: 100, outputTokens } });
  const end = (time: number) => JSON.stringify({ type: "end", time });

  // 1) Parallel overlapping + realistic out-of-order completion (earlier-started tool finishes last) + crossing tool + steering.
  const state = fresh();
  const chunk1 = callsOf("agy", [
    user(1000),
    // Realistic out-of-order completion: [1800, 2200] finishes first, [2000, 2600] second, earlier-started [1500, 3000] finishes last -> union [1500, 3000] (1500ms).
    tool(1800, 2200),
    tool(2000, 2600),
    tool(1500, 3000),
    // Usage 1 at 5000 (crossing tool [4000, 6000] has not finished yet).
    agyUsage("r1", 5000, 100),
    // Duplicate usage for r1 must not split or double-consume the interval.
    agyUsage("r1", 5000, 100),
    // Steered user must not reset the turn.
    user(5100, true),
  ].join("\n"), false, state);
  // Before end: usages are emitted with genMs = 0 (never premature timing).
  assert.deepEqual(chunk1.map((c) => [c.id, c.calls, c.genMs ?? 0]), [["agy:r1", 1, 0], ["agy:r1", 1, 0]]);
  // Simulate restart persistence via speedText/speedOf.
  const persisted = speedText(state.speed!);
  assert.ok(persisted !== null && persisted.startsWith("v1:"), "agy in-flight speed is versioned");
  const resumed: CallState = { model: state.model, codexId: null, speed: speedOf(persisted) };
  const chunk2 = callsOf("agy", [
    // Crossing tool finishes after r1: [4000, 6000] overlaps [1000, 5000] by 1000ms and [5000, 9000] by 1000ms.
    tool(4000, 6000),
    agyUsage("r2", 9000, 200),
    end(9100),
  ].join("\n"), false, resumed);
  // r1 settled as timing-only update (calls=0): wall=4000 - (1500 + 1000) = 1500ms.
  // r2 settled in-place (calls=1): wall=4000 - 1000 = 3000ms.
  assert.deepEqual(chunk2.map((c) => [c.id, c.calls, c.genMs ?? 0]), [["agy:r2", 1, 3000], ["agy:r1", 0, 1500]]);

  // 2) GEN_MOST applies per continuous non-tool generation gap (not whole multi-tool prompt sum).
  const longTool = fresh();
  const longCalls = callsOf("agy", [
    user(0),
    // Long tool wait (> GEN_MOST) is excluded; two short generation gaps (1000ms + 1000ms) -> 2000ms.
    tool(1000, 1000 + GEN_MOST + 500_000),
    agyUsage("ok", GEN_MOST + 502_000, 50),
    // Single uninterrupted non-tool gap > GEN_MOST -> untimed.
    agyUsage("too-long-gap", 2 * GEN_MOST + 503_000, 60),
    end(2 * GEN_MOST + 503_100),
    // Total net > GEN_MOST (3 * 700_000 = 2_100_000 > 1_800_000) across multiple short gaps (each <= GEN_MOST) -> valid!
    user(5_000_000),
    tool(5_700_000, 5_710_000),
    tool(6_410_000, 6_420_000),
    agyUsage("multi-step-long", 7_120_000, 100_000),
    end(7_120_100),
  ].join("\n"), false, longTool);
  assert.deepEqual(longCalls.map((c) => [c.id, c.genMs ?? 0]), [
    ["agy:ok", 2000], ["agy:too-long-gap", 0], ["agy:multi-step-long", 2_100_000],
  ]);

  // 2b) Outlier sample guard (> 500 tok/s): replay (1927 tok / 15ms) and steer overlap (951 tok / 257ms) are skipped
  //     without affecting tokens/calls or neighboring normal segments; legacy 2-tuple (unknown output) also skips timing.
  const outlier = fresh();
  const outlierCalls = callsOf("agy", [
    // Replay: 711ms wall - 696ms tool = 15ms net, 1927 output tokens -> 128,467 tok/s > 500 tok/s -> genMs = 0.
    user(100_000),
    tool(100_015, 100_711),
    agyUsage("replay-1927", 100_711, 1927),
    end(100_711),
    // Steer overlap: normal segment + 951 tok / 257ms (3700 tok/s) + normal segment.
    user(200_000),
    agyUsage("norm-before", 205_000, 250),
    tool(204_933, 208_029),
    user(208_276, true),
    agyUsage("steer-951", 208_286, 951),
    agyUsage("norm-after", 212_286, 200),
    end(212_300),
  ].join("\n"), false, outlier);
  assert.deepEqual(outlierCalls.map((c) => [c.id, c.output, c.calls, c.genMs ?? 0]), [
    ["agy:replay-1927", 1927, 1, 0],
    ["agy:norm-before", 250, 1, 4933],
    ["agy:steer-951", 951, 1, 0],
    ["agy:norm-after", 200, 1, 4000],
  ]);
  // Legacy 2-tuple persisted state (unknown output) must skip timing that segment rather than assuming output=0.
  const legacyState: CallState = { model: null, codexId: null, speed: speedOf('v1:{"s":1000,"u":[["agy:legacy",3000]],"t":[]}') };
  const legacySettled = callsOf("agy", [agyUsage("after-legacy", 5000, 100), end(5100)].join("\n"), false, legacyState);
  assert.deepEqual(legacySettled.map((c) => [c.id, c.genMs ?? 0]), [["agy:after-legacy", 2000]]);
  assert.equal(AGY_MAX_TPS, 500);

  // 2c) Tool negative clock skew tolerance: <= 5ms ignored as 0ms; > 5ms invalidates turn.
  //     Same-ms usage skips 0ms segment without poisoning other valid segments; reversed usage still invalidates turn.
  const jitter = fresh();
  const jitterCalls = callsOf("agy", [
    user(1000),
    tool(1501, 1500), // -1ms jitter -> ignored as 0ms
    tool(2005, 2000), // -5ms jitter -> ignored as 0ms
    agyUsage("same-0", 1000, 10), // 0ms segment (same ms as turn_start) -> skipped
    agyUsage("valid-1", 3000, 100), // 2000ms valid
    agyUsage("same-1", 3000, 10), // 0ms segment (same ms as valid-1) -> skipped
    agyUsage("valid-2", 6000, 150), // 3000ms valid
    end(6100),
    // -6ms skew exceeds 5ms tolerance -> invalidates whole turn.
    user(10_000),
    tool(10_506, 10_500),
    agyUsage("skew-6ms", 12_000, 50),
    end(12_100),
  ].join("\n"), false, jitter);
  assert.deepEqual(jitterCalls.map((c) => [c.id, c.genMs ?? 0]), [
    ["agy:same-0", 0], ["agy:valid-1", 2000], ["agy:same-1", 0], ["agy:valid-2", 3000], ["agy:skew-6ms", 0],
  ]);

  // 3) Invalid/missing times, fractional/>MAX_SAFE_INTEGER times, incomplete turns, and orphan usages never fabricate speed.
  const bad = fresh();
  const badCalls = callsOf("agy", [
    // Orphan usage without user.
    agyUsage("orphan", 1000, 10),
    // Incomplete turn interrupted by new normal user.
    user(2000),
    agyUsage("unended", 3000, 20),
    user(4000),
    // Invalid tool (startedAt - time = 100ms > 5ms) invalidates the turn.
    tool(4600, 4500),
    agyUsage("bad-tool", 5000, 30),
    end(5100),
    // Missing tool startedAt invalidates the turn.
    user(6000),
    JSON.stringify({ type: "tool", time: 6500 }),
    agyUsage("missing-start", 7000, 40),
    end(7100),
    // Out-of-order (decreasing) usage timestamps invalidate the entire turn.
    user(7200),
    agyUsage("rev-1", 7600, 10),
    agyUsage("rev-2", 7500, 10),
    agyUsage("rev-3", 7800, 10),
    end(7900),
    // End earlier than usage invalidates the entire turn.
    user(8000),
    agyUsage("end-early", 8500, 10),
    end(8400),
    // End earlier than tool completion invalidates the entire turn.
    user(8600),
    tool(8700, 9100),
    agyUsage("tool-past-end", 8900, 10),
    end(9000),
    // Fractional timestamp invalidates turn (safe integers only).
    user(9200.5),
    agyUsage("frac-time", 9800, 10),
    end(9900),
    // Unsafe integer (> MAX_SAFE_INTEGER) invalidates turn.
    user(1e20),
    agyUsage("huge-time", 1e20 + 1000, 10),
    end(1e20 + 2000),
    // Valid turn after invalid turns recovers cleanly.
    user(10000),
    agyUsage("good", 11500, 50),
    end(11600),
  ].join("\n"), false, bad);
  assert.deepEqual(badCalls.map((c) => [c.id, c.genMs ?? 0]), [
    ["agy:orphan", 0], ["agy:unended", 0], ["agy:bad-tool", 0], ["agy:missing-start", 0],
    ["agy:rev-1", 0], ["agy:rev-2", 0], ["agy:rev-3", 0], ["agy:end-early", 0], ["agy:tool-past-end", 0],
    ["agy:frac-time", 0], ["agy:huge-time", 0],
    ["agy:good", 1500],
  ]);

  // 4) > 256 disjoint tools (e.g. 300) stay valid across chunk/restart; 2049 disjoint tools (> AGY_MAX_TOOLS=2048) overflow.
  const largeValidLines: string[] = [user(0)];
  for (let i = 0; i < 300; i++) largeValidLines.push(tool(i * 100 + 10, i * 100 + 60));
  largeValidLines.push(agyUsage("many-300", 40_000, 1000));
  const singleChunk300 = callsOf("agy", [...largeValidLines, end(40_100)].join("\n"), false, fresh());
  // 40000 - 300 * 50 = 25000ms.
  assert.deepEqual(singleChunk300.map((c) => [c.id, c.genMs ?? 0]), [["agy:many-300", 25_000]]);
  const splitState = fresh();
  callsOf("agy", largeValidLines.slice(0, 150).join("\n"), false, splitState);
  const resumed300: CallState = { model: null, codexId: null, speed: speedOf(speedText(splitState.speed!)) };
  const splitSettled300 = callsOf("agy", [...largeValidLines.slice(150), end(40_100)].join("\n"), false, resumed300);
  assert.deepEqual(splitSettled300.map((c) => [c.id, c.genMs ?? 0]), [["agy:many-300", 25_000]]);

  const overflow = fresh();
  const manyTools: string[] = [user(0)];
  for (let i = 0; i <= AGY_MAX_TOOLS; i++) manyTools.push(tool(i * 10 + 1, i * 10 + 5));
  manyTools.push(agyUsage("over-tools", 30_000, 10));
  callsOf("agy", manyTools.join("\n"), false, overflow);
  assert.equal(speedText(overflow.speed!), "v1:!", "2049 disjoint tools overflow to invalid marker");
  const afterOverflow = callsOf("agy", [end(30_100), user(40_000), agyUsage("recovered", 41_200, 20), end(41_300)].join("\n"), false, { model: null, codexId: null, speed: speedOf(speedText(overflow.speed!)) });
  assert.deepEqual(afterOverflow.map((c) => [c.id, c.genMs ?? 0]), [["agy:recovered", 1200]]);

  const manyUsages: string[] = [user(0)];
  for (let i = 0; i <= AGY_MAX_USAGES; i++) manyUsages.push(agyUsage(`u${i}`, (i + 1) * 100, 1));
  manyUsages.push(end(100_000));
  assert.ok(callsOf("agy", manyUsages.join("\n"), false, fresh()).every((c) => (c.genMs ?? 0) === 0), "usage overflow stays untimed");

  // Oversized run id stays untimed even when settled in the same chunk (chunk-split invariant).
  const hugeId = "x".repeat(AGY_MAX_ID_BYTES + 1);
  const hugeCalls = callsOf("agy", [user(0), agyUsage(hugeId, 1000, 10), end(1100)].join("\n"), false, fresh());
  assert.deepEqual(hugeCalls.map((c) => c.genMs ?? 0), [0], "oversized run id stays untimed in single chunk");
  // Oversized or unsorted/overlapping persisted speed text is rejected cleanly.
  const oversized = `v1:{"s":0,"u":[["agy:${"a".repeat(AGY_MAX_SPEED_BYTES)}",1,1]],"t":[]}`;
  assert.equal(speedOf(oversized).agy?.invalid, true, "oversized speed text deserializes as invalid");
  assert.equal(speedOf('v1:{"s":0,"u":[],"t":[[10,20],[20,30]]}').agy?.invalid, true, "touching tools rejected by O(N) validator");
  assert.equal(speedOf('v1:{"s":0,"u":[],"t":[[20,30],[10,15]]}').agy?.invalid, true, "unsorted tools rejected by O(N) validator");
});

test("a turn told at once is the calls it says, with the context it ended with; dsh's window comes before its calls", () => {
  const turn = (run: string, calls: number, context: number) =>
    JSON.stringify({ type: "usage", run, time: 1000, model: "swe-2", calls, context, window: 262000, usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 2 } });
  assert.deepEqual(callsOf("devin", [turn("r1", 3, 1252), turn("r2", 0, 0)].join("\n"), false, fresh()).map((c) => [c.id, c.calls, c.context, c.window]), [
    ["devin:r1", 3, 1252, 262000],
    // One that says none: one call, its context not told.
    ["devin:r2", 1, null, 262000],
  ]);
  const dsh = [
    JSON.stringify({ type: "request/context", data: { contextWindow: 128000 } }),
    JSON.stringify({ type: "assistant/message", time: 1000, data: { message: { id: "a1", source: { model: "deepseek-v4" } }, usage: { inputTokens: 10, cacheReadTokens: 90, cacheWriteTokens: 5, outputTokens: 3 } } }),
  ].join("\n");
  assert.deepEqual(callsOf("dsh", dsh, false, fresh()).map((c) => [c.calls, c.context, c.window]), [[1, 105, 128000]]);
});

test("CodeBuddy ACP usage records retain the turn's model and token counts", () => {
  const text = [
    JSON.stringify({ type: "assistant", text: "hello" }),
    JSON.stringify({ type: "usage", run: "r1", time: 1000, model: "codebuddy-model", calls: 2, context: 1252, window: 262000, usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 2 } }),
  ].join("\n");
  assert.deepEqual(callsOf("codebuddy", text, false, fresh()).map((c) => [c.id, c.model, c.input, c.cacheRead, c.cacheWrite, c.output, c.calls, c.context, c.window]), [
    ["codebuddy:r1", "codebuddy-model", 10, 5, 3, 2, 2, 1252, 262000],
  ]);
});

const group = (g: Partial<UsageGroup>): UsageGroup => ({
  day: "", session: "", thread: null, person: null, profile: null, runtime: "", model: null, fast: false, calls: 0, input: 0, cacheRead: 0,
  cacheWrite: 0, cacheWriteLong: 0, output: 0, ...g,
});

test("prices are found however a profile spells the model, and cost counts each kind of token", () => {
  assert.equal(price("claude-opus-5-5")?.input, 4.0);
  assert.equal(price("anthropic/claude-opus-5-5[1m]")?.cacheRead, 0.2);
  assert.equal(price("claude-opus-5")?.input, 5.0);
  assert.equal(price("claude-fable-5-1")?.cacheRead, 0.25);
  assert.equal(price("gpt-6"), null);
  const g = group({ model: "claude-opus-5-5", input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, cacheWriteLong: 1_000_000, output: 1_000_000 });
  // 4 + 0.2 + 5 + 8 + 20
  assert.ok(Math.abs(cost(g)! - 37.2) < 1e-9);
  assert.ok(Math.abs(cost({ ...g, fast: true })! - 74.4) < 1e-9);
  assert.equal(cost({ ...g, model: "gpt-6" }), null);
});

test("GPT usage has a price, and unknown variants do not borrow one", () => {
  for (const [model, input, cached, output] of [
    ["gpt-6-astra", 10.0, 1.0, 50.0],
    ["gpt-6.1-terra", 1.0, 0.05, 5.0],
    ["gpt-6.1-sol", 2.0, 0.1, 10.0],
    ["gpt-6-sol", 2.0, 0.2, 10.0],
    ["gpt-6-luna", 0.1, 0.01, 0.5],
    ["gpt-5.6-sol", 4.0, 0.4, 20.0],
  ] as const) {
    const g = group({ model, input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 });
    assert.ok(Math.abs(cost(g)! - (input + cached + output)) < 1e-9, model);
  }
  assert.deepEqual(price("openai/gpt-6-astra-2026-08-21"), price("gpt-6-astra"));
  assert.deepEqual(price("gpt-6.1-terra"), { input: 1, cacheRead: 0.05, output: 5 });
  assert.equal(price("gpt-6-astra-unknown"), null);
  assert.equal(price("gpt-6-astra:free"), null);
  const astra = (priceTable("en") as any).rows.find((r: any) => r.model === "gpt-6-astra");
  assert.deepEqual([astra.input, astra.cacheRead, astra.output], [10.0, 1.0, 50.0]);
  const terra = (priceTable("zh") as any).rows.find((r: any) => r.model === "gpt-6.1-terra");
  assert.deepEqual([terra.input, terra.cacheRead, terra.cacheWrite, terra.cacheWriteLong, terra.output], [1, 0.05, null, null, 5]);
  // Actual recorded GPT token totals: cached input is already separate from uncached input.
  const g = group({ model: "gpt-6-astra", input: 1_916_566, cacheRead: 71_041_792, output: 245_251 });
  assert.ok(Math.abs(cost(g)! - 102.470002) < 1e-9);
});

test("the price note finishes its explanation in both languages", () => {
  // (said by the client, core-ts views/usage.ts: the station's table carries no words)
  assert.equal((priceTable("zh") as any).note, undefined);
  assert.ok(tr("zh", "station.usage.priceNote").endsWith("。"));
  assert.ok(tr("en", "station.usage.priceNote").endsWith("."));
});

type Rig = { data: string; store: Store; usage: UsageCounter };

function rig(options: { settleMs?: number; safetyMs?: number; clock?: Clock.Clock } = {}): Rig {
  const data = tempdir();
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }] }));
  const store = Store.open(join(data, "stillfail.db"), null, options.clock);
  stores.push(store);
  const usage = new UsageCounter({ store, config: () => ({ dataDir: data, profiles: [{ home: join(data, "homes/cc") }] }), ...options });
  counters.push(usage);
  return { data, store, usage };
}

function session(store: Store, key: string, workspace: string, createdAt: number) {
  store.insertSession({ key, connect: "ember", createdBy: "creator@x", runtime: "claude", profile: "cc", workspace, token: `t-${key}`, createdAt, lastActiveAt: createdAt });
}

function append(path: string, lines: string[]) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, lines.map((l) => `${l}\n`).join(""));
}

const MAX = Number.MAX_SAFE_INTEGER;

/// A TestClock at a day of 2026 (on its own it starts at 1970).
async function today() {
  const time = testClock();
  await time.adjust(Date.parse("2026-10-06T08:00:00Z"));
  return time;
}

test("starting the counter skips idle history and counts only new calls in an active old transcript", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const idle = join(r.data, "old-idle");
  const active = join(r.data, "old-active");
  session(r.store, "idle", idle, now - 120_000);
  session(r.store, "active", active, now - 120_000);
  const path = (where: string) => join(r.data, "transcripts/claude", claudeProject(where), "r.jsonl");
  append(path(idle), [claudeLine("idle-old", now - 60_000, "claude-opus-5-5", usage(10, 0, 0, 0, 1))]);
  append(path(active), [claudeLine("active-old", now - 60_000, "claude-opus-5-5", usage(20, 0, 0, 0, 1)),
    claudeLine("active-new", now + 1, "claude-opus-5-5", usage(3, 0, 0, 0, 1))]);
  r.store.startTurn("active-turn", "active", "input");
  r.store.listSessions = () => { throw new Error("counter enumerated old sessions"); };
  assert.equal(await r.usage.read(), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["active-new"]);
  assert.equal(r.store.usageFiles().has(path(idle)), false);
  await time.adjust(10);
  r.store.endTurn("active-turn", "completed", null, null, null);
  append(path(active), [claudeLine("after", now + 11, "claude-opus-5-5", usage(4, 0, 0, 0, 1))]);
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  assert.equal(await again.read(), 1, "a known transcript resumes after reopening the counter");
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["active-new", "after"]);
});

for (const delay of [0, 1_000]) test(`a new session's first call is counted when its runtime clock is slightly behind the station (created ${delay} ms after cutover)`, async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const since = r.store.now();
  if (delay > 0) await time.adjust(delay);
  const workspace = join(r.data, "new-skewed-session");
  session(r.store, "new-skewed", workspace, r.store.now());
  r.store.startTurn("new-turn", "new-skewed", "input");
  append(join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl"),
    [claudeLine("old-call", since - 60_000, "claude-opus-5-5", usage(9, 0, 0, 0, 1)),
      claudeLine("new-skewed-call", since - 1_000, "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["new-skewed-call"]);
});

test("an already counted response can grow after the counter's starting time", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "working");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  const first = claudeLine("continued", now - 10_000, "claude-opus-5-5", usage(4, 0, 0, 0, 1));
  append(path, [first]);
  const recorded = callsOf("claude", first, false, fresh())[0]!;
  r.store.recordUsage(path, { session: "active", offset: Buffer.byteLength(first + "\n"), model: null }, "claude",
    [[recorded, { turn: null, person: null, thread: null, profile: "cc" }]]);
  const grown = claudeLine("continued", now - 10_000, "claude-opus-5-5", usage(4, 0, 0, 0, 9));
  const changes: StoreChange[] = [];
  const unsubscribe = r.store.subscribe((change) => { if (change.type === "usage") changes.push(change); });
  append(path, [grown]);
  await r.usage.read(new Set(["active"]));
  assert.equal((r.store.db.prepare("SELECT output FROM usage WHERE id = 'continued'").get() as { output: number }).output, 9);
  assert.equal(changes.length, 1, "the updated saved summary is told to readers");
  append(path, [grown]);
  await r.usage.read(new Set(["active"]));
  assert.equal(changes.length, 1, "a repeated unchanged response is not told again");
  unsubscribe();
});

test("the compact counter grows known calls and counts new ones without filling an old transcript", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "compact-counter");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  const old = claudeLine("old-known", now - 60_000, "claude-opus-5-5", usage(4, 0, 0, 0, 1));
  const previous = callsOf("claude", old, false, fresh())[0]!;
  r.store.recordUsage(path, { session: "active", offset: 0, model: null }, "claude",
    [[previous, { turn: null, person: null, thread: null, profile: "cc" }]]);
  installCompactUsage(r.store.db);
  retireUsageIndexes(r.store.db);
  r.store.startTurn("compact-turn", "active", "input");
  append(path, [claudeLine("old-known", now - 60_000, "claude-opus-5-5", usage(4, 0, 0, 0, 5)),
    claudeLine("old-unseen", now - 30_000, "claude-opus-5-5", usage(10, 0, 0, 0, 1)),
    claudeLine("new", now + 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id, output FROM usage ORDER BY id").all().map((row) => [row.id, row.output]),
    [["new", 1], ["old-known", 5]]);
  const quarters = r.store.db.prepare("SELECT SUM(calls) AS calls, SUM(input) AS input FROM usage_15m").get() as { calls: number; input: number };
  assert.deepEqual([quarters.calls, quarters.input], [2, 6], "every call recorded is counted in its quarter, once");
});

test("new usage is counted when its transcript was put away before the counter read it", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "packed-before-reading");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("old", now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1)),
    claudeLine("new", now + 1, "claude-opus-5-5", usage(3, 0, 0, 0, 1))]);
  pack(path);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["new"]);
});

for (const segmented of [false, true]) test(`a tracked ${segmented ? "segmented" : "single-frame"} archive counts a new call despite clock skew`, async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "packed-tracked");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("first", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  append(path, [claudeLine("second", now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  if (segmented) await packFile(path);
  else pack(path);
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  assert.equal(await again.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["first", "second"]);
});

test("a new call in a tracked transcript is counted despite clock skew", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "skewed");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("first", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  append(path, [claudeLine("second", now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  assert.equal(await again.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["first", "second"]);
});

test("a shortened tracked transcript does not bring old calls into the count", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "shortened");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  const first = "first-" + "x".repeat(500);
  append(path, [claudeLine(first, now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  writeFileSync(path, claudeLine("old", now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1)) + "\n");
  assert.equal(await r.usage.read(new Set(["active"])), 0);
  append(path, [claudeLine("new", now - 1, "claude-opus-5-5", usage(3, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), [first, "new"]);
});

for (const format of ["raw", "single-frame", "segmented"] as const) test(`a replaced tracked ${format} transcript does not count its older calls after restart`, async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "replaced");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("first", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  const replacement = [0, 1, 2].map((i) => claudeLine(`old-${i}`, now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1)));
  replacement.push(claudeLine("new", now + 2, "claude-opus-5-5", usage(3, 0, 0, 0, 1)));
  writeFileSync(path, replacement.join("\n") + "\n");
  if (format === "single-frame") pack(path);
  if (format === "segmented") await packFile(path);
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  assert.equal(await again.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["first", "new"]);
});

test("a replacement checkpoint resumes from the new file after an interrupted read", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "replaced-interrupted");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("first", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  const replacement = [0, 1, 2].map((i) => claudeLine(`old-${i}`, now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1)));
  replacement.push(claudeLine("new", now + 2, "claude-opus-5-5", usage(3, 0, 0, 0, 1)));
  writeFileSync(path, replacement.join("\n") + "\n");
  // The program ended with the read under way (before the new file's checkpoint, after it, or done).
  const read = r.usage.read(new Set(["active"]));
  // Done before the end, or stopped by it.
  const stopped = read.then(() => {}, (error: Error) => assert.match(error.message, /stopping/));
  // Asked of the program (its process started, the read sent) before it is ended: what follows holds wherever it was.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await r.usage.stop();
  await stopped;
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  await again.read(new Set(["active"]));
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["first", "new"]);
});

test("a line already started at the tracking boundary is not mistaken for a new call", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "partial-at-cutoff");
  session(r.store, "active", workspace, now - 120_000);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("first", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  const old = claudeLine("old", now - 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1));
  const split = Math.floor(old.length / 2);
  appendFileSync(path, old.slice(0, split));
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  appendFileSync(path, old.slice(split) + "\n" + claudeLine("new", now - 1, "claude-opus-5-5", usage(3, 0, 0, 0, 1)) + "\n");
  assert.equal(await r.usage.read(new Set(["active"])), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["first", "new"]);
});

test("an idle counter does not write a sweep checkpoint", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  r.store.advanceUsageCounter = () => { throw new Error("idle sweep wrote a checkpoint"); };
  assert.equal(await r.usage.read(), 0);
});

test("counting one active transcript does not enumerate every saved transcript", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "active-only");
  session(r.store, "active", workspace, now);
  append(join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl"),
    [claudeLine("new", now + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  r.store.usageFiles = () => { throw new Error("counter enumerated saved transcripts"); };
  assert.equal(await r.usage.read(new Set(["active"])), 1);
});

test("a turn ended before the counter began is not revisited within the safety margin", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "recent-idle");
  session(r.store, "idle", workspace, now - 1_000);
  r.store.startTurn("ended", "idle", "input");
  r.store.endTurn("ended", "completed", null, null, null);
  append(join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl"),
    [claudeLine("old", now, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  r.store.db.prepare("UPDATE usage_counter SET since = ?, through = ? WHERE id = 1").run(now + 1, now + 1);
  r.store.recordUsage = () => { throw new Error("an old idle transcript was read"); };
  assert.equal(await r.usage.read(), 0);
});

test("a running Codex call with a known path does not search old rollouts while its file has yet to appear", async () => {
  const r = rig();
  const key = "chat:c-pending-rollout";
  const id = "pending-rollout";
  const workspace = join(r.data, "workspace");
  const home = join(r.data, "homes/cc");
  const older = join(r.data, "transcripts/codex");
  session(r.store, key, workspace, r.store.now());
  r.store.setSessionRuntime(key, "codex", "cc", false, null, null, null, null);
  r.store.setRuntimeSessionId(key, id);
  r.store.ranIn(key, id, "cc");
  r.store.setRunning(key, true);
  for (let i = 0; i < 100; i++) mkdirSync(join(older, String(i)), { recursive: true });
  const expected = join(home, "sessions/2026/11/03", `rollout-${id}.jsonl`);
  assert.equal(rememberCodexRollout(home, id, expected), expected);
  const listed: string[] = [];
  const real = fs.readdirSync;
  fs.readdirSync = ((dir: fs.PathLike, ...args: unknown[]) => (listed.push(String(dir)), (real as (...xs: unknown[]) => unknown)(dir, ...args))) as typeof real;
  syncBuiltinESMExports();
  try {
    assert.equal(await r.usage.read(new Set([key])), 0);
    const at = iso(r.store.now());
    append(expected, [
      JSON.stringify({ timestamp: at, type: "session_meta", payload: { id, cwd: workspace } }),
      JSON.stringify({ timestamp: at, type: "turn_context", payload: { model: "gpt-6" } }),
      JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count", info: {
        total_token_usage: { total_tokens: 3 }, last_token_usage: { input_tokens: 2, cached_input_tokens: 0, output_tokens: 1 },
      } } }),
    ]);
    assert.equal(await r.usage.read(new Set([key])), 1, "the call is counted when the file appears");
    assert.deepEqual(listed.filter((path) => path === older || path.startsWith(`${older}/`)), []);
  } finally {
    fs.readdirSync = real;
    syncBuiltinESMExports();
  }
});

test("a turn finishing after its chat switches runtime is counted on its original account", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const workspace = join(r.data, "sessions/ember/c-switch/workspace");
  const key = "chat:c-switch";
  session(r.store, key, workspace, r.store.now());
  r.store.startTurnFor("t1", key, "input", { profile: "cc", person: "a@x", thread: null });
  r.store.setRuntimeSessionId(key, "r1");
  r.store.ranIn(key, "r1", "cc");
  r.store.setSessionRuntime(key, "codex", "cx", false, null, null, null, null);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r1.jsonl");
  append(path, [claudeLine("m1", r.store.now(), "claude-opus-5-5", usage(10, 0, 0, 0, 1))]);
  r.store.endTurn("t1", "completed", null, null, null);
  assert.equal(await r.usage.read(), 1);
  const rows = r.store.usageGroups(0, MAX, 0);
  assert.deepEqual(rows.map((g) => [g.input, g.profile]), [[10, "cc"]]);
  assert.equal(await r.usage.read(), 0);
});

test("a switched runtime counts new calls without filling older calls from its transcript", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const now = r.store.now();
  const workspace = join(r.data, "sessions/ember/c-switch-old/workspace");
  const key = "chat:c-switch-old";
  session(r.store, key, workspace, now - 120_000);
  r.store.startTurnFor("t1", key, "input", { profile: "cc", person: "a@x", thread: null });
  r.store.setRuntimeSessionId(key, "r1");
  r.store.ranIn(key, "r1", "cc");
  r.store.setSessionRuntime(key, "codex", "cx", false, null, null, null, null);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r1.jsonl");
  append(path, [claudeLine("old", now - 60_000, "claude-opus-5-5", usage(10, 0, 0, 0, 1)),
    claudeLine("new", now + 1, "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  r.store.endTurn("t1", "completed", null, null, null);
  assert.equal(await r.usage.read(), 1);
  assert.deepEqual(r.store.db.prepare("SELECT id FROM usage ORDER BY id").all().map((row) => row.id), ["new"]);
});

test("each call is counted once, for whom its turn worked, where and on what", async () => {
  const time = await today();
  const pause = () => time.adjust(15);
  const r = rig({ clock: time.clock });
  const workspace = join(r.data, "sessions/ember/c-1/workspace");
  const created = r.store.now();
  session(r.store, "chat:c-1", workspace, created);
  const chat = r.store.openThreadOf("ember", "ember", "1.0", null, "creator@x", "chat:c-1");
  r.store.joinThread(chat.id, "chat:c-1", "ember");
  await pause();
  // A turn from before turns said whom they were for: its first person's message says.
  r.store.startTurn("t1", "chat:c-1", "input");
  r.store.db.prepare("UPDATE turns SET person = NULL WHERE id = 't1'").run();
  const [n] = r.store.insertMessage(newMessage(chat.id, "2.0", "person", "b@x", "hi"));
  r.store.deliver(chat.id, n, ["chat:c-1"]);
  r.store.markDelivered("chat:c-1", [{ thread: chat.id, n, apart: false }]);
  r.store.endTurn("t1", "completed", null, null, null);
  await pause();
  r.store.startTurnFor("t2", "chat:c-1", "input", { profile: "cc2", person: "a@x", thread: chat.id });
  r.store.endTurn("t2", "completed", null, null, null);
  await pause();
  // A job's notice is no one's: the automated turns' own (AUTOMATED_PERSON), in the chat of the turn before.
  r.store.startTurn("t3", "chat:c-1", "job");
  const starts = r.store.listTurns("chat:c-1").map((t) => t.summary.startedAt);

  const project = join(r.data, "transcripts/claude", claudeProject(workspace));
  const main = join(project, "r1.jsonl");
  append(main, [
    // From a terminal, before the station had it: not counted.
    claudeLine("m0", created - 60_000, "claude-opus-5-5", usage(1, 0, 0, 0, 1)),
    claudeLine("m1", starts[0]! + 1, "claude-opus-5-5", usage(10, 0, 0, 0, 1)),
    claudeLine("m2", starts[1]! + 1, "claude-opus-5-5", usage(20, 0, 0, 0, 2)),
  ]);
  append(join(project, "r1/subagents/agent-a.jsonl"), [claudeLine("s1", starts[1]! + 2, "claude-haiku-4-5", usage(5, 0, 0, 0, 5))]);
  assert.equal(r.usage.readingAll(), true);
  assert.equal(await r.usage.read(), 3);
  assert.equal(r.usage.readingAll(), false);

  const rows = r.store.usageGroups(0, MAX, 0).sort((a, b) => a.input - b.input);
  assert.deepEqual(rows.map((g) => [g.input, g.person, g.profile, g.thread]), [[5, "a@x", "cc2", chat.id], [10, "b@x", "cc", chat.id], [20, "a@x", "cc2", chat.id]]);

  // Read again: only what was written since, and nothing twice (the last line of a response written again too).
  append(main, [claudeLine("m2", starts[1]! + 1, "claude-opus-5-5", usage(20, 0, 0, 0, 9)), claudeLine("m3", starts[2]! + 1, "claude-opus-5-5", usage(30, 0, 0, 0, 3))]);
  assert.equal(await r.usage.read(), 1);
  const all = r.store.usageGroups(0, MAX, 0);
  const total = (f: (g: UsageGroup) => number) => all.reduce((s, g) => s + f(g), 0);
  assert.deepEqual([total((g) => g.calls), total((g) => g.input), total((g) => g.output)], [4, 65, 1 + 9 + 5 + 3]);
  const job = all.find((g) => g.input === 30)!;
  assert.deepEqual([job.person, job.thread], [AUTOMATED_PERSON, chat.id]);
  assert.equal(r.store.usageSince(), starts[0]! + 1);

  // Its session gone, what it spent stays.
  r.store.deleteSession("chat:c-1");
  assert.equal(r.store.usageGroups(0, MAX, 0).reduce((s, g) => s + g.calls, 0), 4);
});

test("each part's calls are put to the turns they were made in", async () => {
  const time = await today();
  const pause = () => time.adjust(15);
  const r = rig({ clock: time.clock });
  const workspace = join(r.data, "sessions/ember/c-1/workspace");
  session(r.store, "chat:c-1", workspace, r.store.now());
  const chat = r.store.openThreadOf("ember", "ember", "1.0", null, "creator@x", "chat:c-1");
  r.store.joinThread(chat.id, "chat:c-1", "ember");
  await pause();
  r.store.startTurnFor("t1", "chat:c-1", "input", { profile: "cc", person: "a@x", thread: chat.id });
  const main = join(r.data, "transcripts/claude", claudeProject(workspace), "r1.jsonl");
  const at = () => r.store.now() + 1;
  append(main, [claudeLine("m1", at(), "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  // The same turn going on: read on from where it was left.
  await pause();
  append(main, [claudeLine("m2", at(), "claude-opus-5-5", usage(2, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  // A turn begun (a job's notice: the automated turns', not the one before's), and a message taken during it (into
  // it: it stays whose it was).
  await pause();
  r.store.startTurn("t2", "chat:c-1", "job");
  append(main, [claudeLine("m3", at(), "claude-opus-5-5", usage(3, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  await pause();
  const [n] = r.store.insertMessage(newMessage(chat.id, "2.0", "person", "b@x", "再看看"));
  r.store.deliver(chat.id, n, ["chat:c-1"]);
  r.store.markDelivered("chat:c-1", [{ thread: chat.id, n, apart: false }]);
  append(main, [claudeLine("m4", at(), "claude-opus-5-5", usage(4, 0, 0, 0, 1))]);
  assert.equal(await r.usage.read(), 1);
  // Each for whom its turn worked: the person's two, and the job's with the one during it, apart.
  assert.deepEqual(r.store.usageGroups(0, MAX, 0).map((g) => [g.calls, g.input, g.person, g.thread]), [[2, 3, "a@x", chat.id], [2, 7, AUTOMATED_PERSON, chat.id]]);
});

test("days are the asker's own", async () => {
  const time = testClock();
  const r = rig({ clock: time.clock });
  const workspace = join(r.data, "w");
  session(r.store, "k", workspace, 0);
  // 2026-10-01T23:30Z: still the 1st in UTC, the 2nd in UTC+8.
  const at = parseIso("2026-10-01T23:30:00.000Z")!;
  append(join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl"), [claudeLine("m", at, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  await r.usage.read(new Set(["k"]));
  assert.equal(r.store.usageGroups(0, MAX, 0)[0]!.day, "2026-10-01");
  assert.equal(r.store.usageGroups(0, MAX, 480)[0]!.day, "2026-10-02");
  assert.deepEqual(r.store.usageGroups(at + 1, MAX, 0), []);
});

/// All of a read_from: its text and where it ends; null for nothing.
async function readAll(path: string, offset: number): Promise<[string, number] | null> {
  let text = "";
  let end: number | null = null;
  for await (const part of readFrom(path, offset)) {
    text += part.text;
    end = part.offset;
  }
  return end === null ? null : [text, end];
}

const pack = (path: string) => {
  writeFileSync(`${path}.zst`, zstdCompressSync(readFileSync(path)));
  unlinkSync(path);
};
const restore = (path: string) => {
  writeFileSync(path, zstdDecompressSync(readFileSync(`${path}.zst`)));
  unlinkSync(`${path}.zst`);
};

test("compressed history keeps usage offsets and sub-agent discovery", async () => {
  const root = tempdir();
  const main = join(root, "session.jsonl");
  const sub = join(root, "session/subagents/agent.jsonl");
  mkdirSync(dirname(sub), { recursive: true });
  writeFileSync(main, "first\nsecond\n");
  writeFileSync(sub, "child\n");
  pack(main);
  pack(sub);
  assert.deepEqual(await readAll(main, 6), ["second\n", 13]);
  assert.equal(await readAll(main, 13), null);
  const files = await claudeFiles(root, "session");
  assert.ok(files.some(([p, s]) => p === main && !s));
  assert.ok(files.some(([p, s]) => p === sub && s));
  restore(main);
  appendFileSync(main, "third\n");
  assert.deepEqual(await readAll(main, 13), ["third\n", 19]);
});

test("starting the counter leaves idle compressed transcripts alone, whether counted before or not", async () => {
  const time = await today();
  const r = rig({ clock: time.clock });
  const read = join(r.data, "w1");
  const never = join(r.data, "w2");
  session(r.store, "k1", read, 0);
  session(r.store, "k2", never, 0);
  const first = join(r.data, "transcripts/claude", claudeProject(read), "r1.jsonl");
  const line = claudeLine("m1", 1000, "claude-opus-5-5", usage(1, 0, 0, 0, 1));
  append(first, [line]);
  // This was counted by an earlier station before the new counter's starting time.
  r.store.recordUsage(first, { session: "k1", offset: Buffer.byteLength(line + "\n"), model: null }, "claude",
    [[callsOf("claude", line, false, fresh())[0]!, { turn: null, person: null, thread: null, profile: "cc" }]]);
  // A call the older station never counted was put away with that transcript.
  append(first, [claudeLine("m2", 2000, "claude-opus-5-5", usage(2, 0, 0, 0, 2))]);
  pack(first);
  const second = join(r.data, "transcripts/claude", claudeProject(never), "r2.jsonl");
  append(second, [claudeLine("m3", 3000, "claude-opus-5-5", usage(3, 0, 0, 0, 3))]);
  pack(second);
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  assert.equal(await again.read(), 0);
  assert.equal(r.store.usageFiles().has(second), false);
  assert.deepEqual(r.store.usageGroups(0, MAX, 0).map((g) => g.input), [1]);
});

test("a large compressed file is read in parts from its offset, and from its start once shorter than that", async () => {
  const root = tempdir();
  const path = join(root, "big.jsonl");
  const line = (i: number) => `${String(i).padStart(6, "0")}${"y".repeat(99_993)}\n`;
  const text = Array.from({ length: 30 }, (_, i) => line(i)).join("") + "partial";
  writeFileSync(path, text);
  pack(path);
  const whole = text.length - "partial".length;
  const offsets: number[] = [];
  let read = "";
  for await (const p of readFrom(path, line(0).length * 7)) {
    offsets.push(p.offset);
    read += p.text;
  }
  assert.ok(offsets.length > 1, "in parts");
  assert.equal(offsets.at(-1), whole);
  assert.equal(read, text.slice(line(0).length * 7, whole));
  assert.deepEqual(await readAll(path, whole), null);
  assert.deepEqual(await readAll(path, whole + 100), [text.slice(0, whole), whole]);
});

test("a transcript put away in segments is read from the segment its offset is in, not from its start", async () => {
  const root = tempdir();
  const path = join(root, "big.jsonl");
  const line = (i: number) => `${String(i).padStart(6, "0")}${"y".repeat(99_993)}\n`;
  const text = Array.from({ length: Math.ceil((SEGMENT * 2) / line(0).length) }, (_, i) => line(i)).join("");
  writeFileSync(path, text);
  await packFile(path);
  // Its first segment unreadable: what is after it is read all the same.
  const file = openSync(`${path}.zst`, "r+");
  writeSync(file, Buffer.alloc(64, 0xff), 0, 64, 32);
  closeSync(file);
  const from = text.length - line(0).length * 3;
  let read = "";
  for await (const p of readFrom(path, from)) read += p.text;
  assert.equal(read, text.slice(from));
  assert.equal(await readAll(path, text.length), null);
});

test("a file read in parts records each part's whole lines and leaves a partial last line for later", async () => {
  const root = tempdir();
  const path = join(root, "big.jsonl");
  // Lines past a part's size (1 MiB), and one unfinished.
  const line = `${"x".repeat(300_000)}\n`;
  writeFileSync(path, `${line.repeat(8)}partial`);
  const parts: number[] = [];
  for await (const p of readFrom(path, 0)) parts.push(p.offset);
  assert.ok(parts.length > 1);
  assert.equal(parts.at(-1), line.length * 8);
});

for (const truncated of [false, true]) test(`a dense transcript whose read was stopped is read on by the next, each call once${truncated ? ", after it was shortened" : ""}`, async () => {
  const time = testClock();
  const r = rig({ clock: time.clock });
  const workspace = join(r.data, "dense");
  session(r.store, "k", workspace, 0);
  const path = join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl");
  append(path, [claudeLine("before", 1000, "claude-opus-5-5", usage(1, 0, 0, 0, 1)), " ".repeat(200_000)]);
  assert.equal(await r.usage.read(new Set(["k"])), 1);
  const previous = r.store.usageFiles().get(path)!;
  if (truncated) writeFileSync(path, "");
  const count = 350;
  append(path, Array.from({ length: count }, (_, i) => claudeLine(`dense-${i}`, 2000 + i, "claude-opus-5-5", usage(1, 0, 0, 0, 1))));
  if (truncated) assert.ok(readFileSync(path).length < previous.offset);
  // The program ended with the read under way: what it wrote is each batch with its position (stillfail-pion).
  const read = r.usage.read(new Set(["k"]));
  // Done before the end, or stopped by it.
  const stopped = read.then(() => {}, (error: Error) => assert.match(error.message, /stopping/));
  // Asked of the program (its process started, the read sent) before it is ended: what follows holds wherever it was.
  await new Promise<void>((resolve) => setImmediate(resolve));
  await r.usage.stop();
  await stopped;
  const again = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes/cc") }] }), clock: time.clock });
  counters.push(again);
  await again.read(new Set(["k"]));
  assert.equal((r.store.db.prepare("SELECT COUNT(*) AS n FROM usage").get() as { n: number }).n, count + 1);
  assert.equal(r.store.usageFiles().get(path)?.offset, readFileSync(path).length);
});

test("a line spanning several parts is returned whole with its byte offset, both raw and put away", async () => {
  const path = join(tempdir(), "long.jsonl");
  const prefix = "first\n";
  const line = `${"x".repeat(3 << 20)}🧭\n`;
  writeFileSync(path, `${prefix}${line}unfinished`);
  const end = Buffer.byteLength(prefix + line);
  const check = async () => {
    const read = await readAll(path, Buffer.byteLength(prefix));
    assert.ok(read);
    assert.equal(read[0].length, line.length);
    assert.equal(read[0].slice(-3), "🧭\n");
    assert.equal(read[1], end);
    assert.equal(await readAll(path, end), null);
  };
  await check();
  pack(path);
  await check();
});

test("a turn's end is read shortly after, and the pages are told", async () => {
  const time = await today();
  const r = rig({ settleMs: 20, safetyMs: 60_000, clock: time.clock });
  const workspace = join(r.data, "w");
  session(r.store, "k", workspace, r.store.now() - 1000);
  const told: StoreChange[] = [];
  r.store.subscribe((c) => told.push(c));
  r.usage.start();
  // Everything read once, it waits (the first wait: the round's).
  await time.begun(1);
  assert.equal(r.usage.readingAll(), false);
  const calls = () => r.store.usageGroups(0, MAX, 0).reduce((s, g) => s + g.calls, 0);
  assert.equal(calls(), 0);
  r.store.startTurn("t1", "k", "input");
  const made = r.store.now() + 1;
  append(join(r.data, "transcripts/claude", claudeProject(workspace), "r.jsonl"), [claudeLine("m", made, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  // Woken, it lets the burst settle; a turn starting is not its end: it waits again, nothing read (a read would come
  // before that wait).
  await time.begun(2);
  await time.adjust(20);
  await time.begun(3);
  assert.equal(calls(), 0);
  r.store.endTurn("t1", "completed", null, null, null);
  await time.begun(4);
  await time.adjust(20);
  await time.begun(5);
  assert.equal(calls(), 1);
  // Told once the read is over (the rows are there a moment before), with the sessions it counted anew and when the
  // earliest call it recorded was made (a page holding the usage reads again from that day on).
  assert.deepEqual(told.filter((c) => c.type === "usage"), [{ type: "usage", sessions: ["k"], from: made }]);
  await r.usage.stop();
});

test("asked, a working session is read before its turn ends; its execution details add it up and price it", async () => {
  const time = await today();
  const r = rig({ settleMs: 20, safetyMs: 60_000, clock: time.clock });
  const workspace = join(r.data, "w");
  session(r.store, "k", workspace, r.store.now() - 1000);
  r.usage.start();
  await time.begun(1);
  r.store.startTurn("t1", "k", "input");
  const project = join(r.data, "transcripts/claude", claudeProject(workspace));
  const at = r.store.now() + 1;
  append(join(project, "r.jsonl"), [claudeLine("m", at, "claude-opus-5-5", usage(10, 1000, 0, 0, 100))]);
  await time.begun(2);
  await time.adjust(20);
  await time.begun(3);
  assert.deepEqual(r.store.usageOfSession("k"), [], "a turn starting is not its end");
  // Another at work, not asked of: not read with it.
  const other = join(r.data, "w2");
  session(r.store, "j", other, r.store.now() - 1000);
  r.store.startTurn("t2", "j", "input");
  append(join(r.data, "transcripts/claude", claudeProject(other), "r.jsonl"), [claudeLine("n", r.store.now() + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  await time.begun(4);
  await time.adjust(20);
  await time.begun(5);
  r.usage.soon("k");
  await time.begun(6);
  await time.adjust(20);
  await time.begun(7);
  // Opus 5.5: $4 in, $0.2 read, $20 out.
  r.store.setRuntimeSessionId("k", "r");
  assert.deepEqual(usageNow(r.store, "k"), {
    modelCalls: 1, inputTokens: 1010, cachedTokens: 1000, outputTokens: 100, cost: (10 * 4 + 1000 * 0.2 + 100 * 20) / 1e6, unpricedCalls: 0,
    model: "claude-opus-5-5", contextTokens: 1010, contextWindow: null, lastCallAt: at,
  });
  assert.deepEqual(r.store.usageOfSession("j"), [], "only the one asked of");
  await r.usage.stop();
});

test("a session's usage says how long its cache lasts after its last call, by what it last wrote, and what reading it all again costs", () => {
  const call = (at: number, cacheWrite: number, cacheWriteLong: number, fast = false): ContextCall =>
    ({ turn: "t", profile: null, runtime: "claude", model: "claude-opus-5-5", context: 200_000, window: null, at, fast, cacheWrite, cacheWriteLong });
  const groups: UsageGroup[] = [{ day: "", session: "k", thread: null, person: null, profile: null, runtime: "claude", model: "claude-opus-5-5", fast: false, calls: 3, input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0 }];
  const of = (calls: ReturnType<typeof call>[]) => usageNow({ usageOfSession: () => groups, lastContexts: (_, limit) => calls.slice(-limit), conversationSince: () => 0 }, "k")!;
  // An hour's write, then a call that only read: an hour from the last; all of it written for an hour again at $4 ×2.
  const long = of([call(1000, 0, 5000), call(2000, 0, 0)]);
  assert.deepEqual([long.lastCallAt, long.cacheMs, long.rereadCost], [2000, 3_600_000, (200_000 * 4 * 2) / 1e6]);
  // Five minutes', in fast mode: twice the price.
  const short = of([call(1000, 0, 5000), call(2000, 300, 0, true)]);
  assert.deepEqual([short.cacheMs, short.rereadCost], [300_000, ((200_000 * 4 * 1.25) / 1e6) * 2]);
  // Nothing told of what was written (Codex): not said how long it lasts.
  const none = of([call(1000, 0, 0)]);
  assert.deepEqual([none.lastCallAt, none.cacheMs, none.rereadCost], [1000, undefined, undefined]);
  // Same timestamp, but ordered by call id: a switch ends the segment even if the next call switches back.
  const written = call(1000, 0, 5000);
  const read = call(1000, 0, 0);
  for (const switchTo of [{ model: "claude-sonnet-5" }, { profile: "example" }, { runtime: "codex" }]) {
    assert.equal(of([written, { ...read, ...switchTo }]).cacheMs, undefined);
    assert.equal(of([written, { ...read, ...switchTo }, read]).cacheMs, undefined);
  }
  assert.equal(of([{ ...written, runtime: undefined }, read]).cacheMs, undefined, "legacy writes have no runtime identity");
});

// ── against the Rust's own count, on a copy of a real station ──

const WORK = process.env.USAGE_WORK ?? "/tmp/usage-work";
const SNAPSHOT = join(WORK, "transcripts");

type DayTotal = { day: string; calls: number; input: number; cacheRead: number; cacheWrite: number; cacheWriteLong: number; output: number };
const DAYS = `SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day, COUNT(*) AS calls, SUM(input) AS input, SUM(cache_read) AS cacheRead,
  SUM(cache_write) AS cacheWrite, SUM(cache_write_long) AS cacheWriteLong, SUM(output) AS output FROM usage GROUP BY day ORDER BY day`;
const ROWS = "SELECT id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output FROM usage";

test("on a real station's copy, the calls counted are the Rust's", { skip: !existsSync(SNAPSHOT) && `no ${SNAPSHOT}` }, async (t) => {
  // The copy holds what the Rust recorded; its transcripts (cut where the Rust's offsets stood) are at SNAPSHOT.
  const dir = tempdir();
  copyFileSync(join(WORK, "stillfail.db"), join(dir, "stillfail.db"));
  if (existsSync(join(WORK, "stillfail.db-wal"))) copyFileSync(join(WORK, "stillfail.db-wal"), join(dir, "stillfail.db-wal"));
  symlinkSync(SNAPSHOT, join(dir, "transcripts"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  stores.push(store);
  store.db.exec("DELETE FROM usage; DELETE FROM usage_files");
  const counter = new UsageCounter({ store, config: () => ({ dataDir: dir, profiles: [] }) });

  // How long the main thread is held while it reads: a 1 ms timer's lateness, and the event loop's delay.
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  let worst = 0;
  let previous = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - previous);
    previous = now;
  }, 1);
  const began = performance.now();
  const added = await counter.read();
  const took = performance.now() - began;
  clearInterval(probe);
  delay.disable();
  const again = performance.now();
  const more = await counter.read();
  const tookAgain = performance.now() - again;
  t.diagnostic(`first read: ${added} calls in ${Math.round(took)} ms; longest gap between 1 ms ticks ${worst.toFixed(1)} ms; ` +
    `loop delay p50 ${(delay.percentile(50) / 1e6).toFixed(1)} ms, p99 ${(delay.percentile(99) / 1e6).toFixed(1)} ms, max ${(delay.max / 1e6).toFixed(1)} ms`);
  t.diagnostic(`second read: ${more} new calls in ${Math.round(tookAgain)} ms`);

  const rust = new DatabaseSync(join(WORK, "stillfail.db"), { readOnly: true });
  const theirs = rust.prepare(DAYS).all() as DayTotal[];
  const ours = store.db.prepare(DAYS).all() as DayTotal[];
  const byId = (db: DatabaseSync) => new Map((db.prepare(ROWS).all() as any[]).map((r) => [r.id, r]));
  const [a, b] = [byId(rust), byId(store.db)];
  const missing = [...a.keys()].filter((id) => !b.has(id));
  const extra = [...b.keys()].filter((id) => !a.has(id));
  const fields = ["at", "session", "turn", "thread", "person", "profile", "runtime", "model", "subagent", "fast", "input", "cache_read", "cache_write", "cache_write_long", "output"];
  const differ = new Map<string, number>();
  for (const [id, r] of a) {
    const o = b.get(id);
    if (!o) continue;
    for (const f of fields) if (r[f] !== o[f]) differ.set(f, (differ.get(f) ?? 0) + 1);
  }
  t.diagnostic(`rows: Rust ${a.size}, TS ${b.size}; only the Rust's ${missing.length}, only the TS's ${extra.length}; fields differing: ${JSON.stringify(Object.fromEntries(differ))}`);
  t.diagnostic(`days: ${theirs.length}; differing: ${JSON.stringify(theirs.filter((d, i) => JSON.stringify(d) !== JSON.stringify(ours[i])).map((d) => d.day))}`);
  rust.close();
  assert.deepEqual(ours, theirs);
  assert.equal(more, 0);
});

test("a session's summary says what its calls used as recorded: added up and priced, and where its last call of its own left its context", () => {
  const store = Store.open(":memory:", null);
  stores.push(store);
  store.insertSession({ key: "k", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/k", token: "k", createdAt: 1, lastActiveAt: 1, runtimeSessionId: "r1" });
  keepUsage(store, "k");
  assert.equal(store.sessionUsage("k"), null, "no call: none");
  const of = { turn: null, person: null, thread: null, profile: "cc" };
  const call = (id: string, at: number, subagent: boolean, input: number, window: number | null = null): [UsageCall, UsageFor] => [
    { id, at, model: subagent ? "claude-haiku-4-5" : "claude-opus-5-5", subagent, fast: false, input, cacheRead: 100, cacheWrite: 10, cacheWriteLong: 0, output: 5,
      calls: 1, context: subagent ? null : input + 110, window },
    of,
  ];
  store.recordUsage("/t.jsonl", { session: "k", offset: 1, model: null }, "claude", [call("a", 1000, false, 1), call("b", 2000, false, 2, 1000), call("c", 3000, true, 50)]);
  keepUsage(store, "k", true);
  const kept = store.sessionUsage("k");
  // The model, the context and the window of its last call of its own (not a subagent's).
  assert.deepEqual([kept.modelCalls, kept.inputTokens, kept.cachedTokens, kept.outputTokens, kept.model, kept.contextTokens, kept.contextWindow], [3, 383, 300, 15, "claude-opus-5-5", 112, 1000]);
  assert.ok(kept.cost > 0);
  assert.deepEqual(kept, usageNow(store, "k"), "as its chat says it while it works");
  // A context not told is not said.
  store.recordUsage("/t.jsonl", { session: "k", offset: 2, model: null }, "claude", [[{ ...call("d", 4000, false, 3)[0], context: null }, of]]);
  keepUsage(store, "k", true);
  assert.deepEqual([store.sessionUsage("k").modelCalls, "contextTokens" in store.sessionUsage("k")], [4, false]);
  // Its context cleared (换新上下文): none said, nor when its cache is over, until its next conversation's first call.
  const context = () => {
    const u = store.sessionUsage("k");
    return [u.modelCalls, u.contextTokens, u.lastCallAt];
  };
  store.recordUsage("/t.jsonl", { session: "k", offset: 3, model: null }, "claude", [call("e", 5000, false, 4)]);
  keepUsage(store, "k", true);
  assert.deepEqual(context(), [5, 114, 5000]);
  store.setRuntimeSessionId("k", null);
  keepUsage(store, "k", true);
  assert.deepEqual(context(), [5, undefined, undefined], "cleared");
  const began = store.now();
  store.ranIn("k", "r2", "cc");
  store.setRuntimeSessionId("k", "r2");
  keepUsage(store, "k", true);
  assert.deepEqual(context(), [5, undefined, undefined], "a new conversation, before its first call");
  store.recordUsage("/t2.jsonl", { session: "k", offset: 1, model: null }, "claude", [call("f", began + 1000, false, 6)]);
  keepUsage(store, "k", true);
  assert.deepEqual(context(), [6, 116, began + 1000], "its first call");
});

test("a session deleted leaves nothing in the counter: one made again with its key has its turn's end read", async () => {
  const time = await today();
  const r = rig({ settleMs: 20, safetyMs: 60_000, clock: time.clock });
  const calls = () => r.store.usageGroups(0, MAX, 0).reduce((s, g) => s + g.calls, 0);
  session(r.store, "k", join(r.data, "w"), r.store.now() - 1000);
  r.usage.start();
  await time.begun(1);
  r.store.startTurn("t1", "k", "input");
  append(join(r.data, "transcripts/claude", claudeProject(join(r.data, "w")), "r.jsonl"), [claudeLine("m1", r.store.now() + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  r.store.endTurn("t1", "completed", null, null, null);
  // Its turn's end as the counter keeps it: later than the next one's of a session made again with its key.
  r.store.db.prepare("UPDATE turns SET ended_at = ? WHERE id = 't1'").run(r.store.now() + 3_600_000);
  await time.begun(2);
  await time.adjust(20);
  await time.begun(3);
  assert.equal(calls(), 1);
  r.store.deleteSession("k");
  const again = join(r.data, "w-again");
  session(r.store, "k", again, r.store.now());
  r.store.startTurn("t2", "k", "input");
  append(join(r.data, "transcripts/claude", claudeProject(again), "r.jsonl"), [claudeLine("m2", r.store.now() + 1, "claude-opus-5-5", usage(1, 0, 0, 0, 1))]);
  r.store.endTurn("t2", "completed", null, null, null);
  await time.begun(4);
  await time.adjust(20);
  await time.begun(5);
  assert.equal(calls(), 2, "the new session's turn is read as it ends, not held back by the deleted one's");
  await r.usage.stop();
});
