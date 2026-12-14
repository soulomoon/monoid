import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store/store.ts";
import { installCompactUsage } from "../src/store/usage-compact.ts";
import { COMPACTION_TIMES_MAX } from "../src/store/rows.ts";

const MIN = 60_000;

function makeCall(id: string, at: number, context: number, model = "gemini-4-neon") {
  return {
    id, at, model, subagent: false, fast: false, input: 100,
    cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 10, calls: 1, context, window: 1_000_000,
  };
}

test("compaction metrics: AGY usage halving increments compactions and compactionTimes, deduplicated against explicit compacted within 60s", () => {
  const dir = mkdtempSync(join(tmpdir(), "compaction-metrics-"));
  const dbPath = join(dir, "station.db");
  const store = Store.open(dbPath);
  try {
    store.insertSession({
      key: "chat:agy-1", connect: "ember", runtime: "agy", profile: "ag",
      workspace: "/w", token: "tok-1", ws: "W1", createdAt: 0, lastActiveAt: 0,
      runtimeSessionId: "rs-1",
    });
    installCompactUsage(store.db);
    const owner = { turn: "t1", thread: null, person: "lin@example.com", profile: "ag" };

    // Call 1: context 120k (no compaction yet)
    store.recordUsage("/agy/1", { session: "chat:agy-1", offset: 1, model: "gemini-4-neon" }, "agy", [
      [makeCall("agy:1", 10 * MIN, 120_000), owner],
    ]);
    let sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, undefined);
    assert.equal(sess.compactionTimes, undefined);

    // Call 2: context drops to 40k (< 120k / 2) -> AGY usage halving detected!
    store.recordUsage("/agy/1", { session: "chat:agy-1", offset: 2, model: "gemini-4-neon" }, "agy", [
      [makeCall("agy:2", 30 * MIN, 40_000), owner],
    ]);
    sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, 1);
    assert.deepEqual(sess.compactionTimes, [30 * MIN]);

    // Explicit compacted event at 50m -> increments to 2
    store.noteCompacted("chat:agy-1", 50 * MIN);
    sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, 2);
    assert.deepEqual(sess.compactionTimes, [30 * MIN, 50 * MIN]);

    // Usage halving 5 minutes after explicit compacted (prev at 49m, explicit at 50m, next call at 55m):
    // previous.at <= T < call.at falls inside [previous.at - 60s, call.at + 60s] -> deduplicated, stays 2!
    store.recordUsage("/agy/1", { session: "chat:agy-1", offset: 3, model: "gemini-4-neon" }, "agy", [
      [makeCall("agy:3", 49 * MIN, 150_000), owner],
      [makeCall("agy:4", 55 * MIN, 30_000), owner],
    ]);
    sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, 2);
    assert.deepEqual(sess.compactionTimes, [30 * MIN, 50 * MIN]);

    // Back-to-back explicit compacted events (e.g. auto + manual within 60s) both count!
    store.noteCompacted("chat:agy-1", 50 * MIN + 30_000);
    sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, 3);
    assert.deepEqual(sess.compactionTimes, [30 * MIN, 50 * MIN, 50 * MIN + 30_000]);

    // Usage halving > 60s later (80m, prev 75m) -> counts as 4th compaction!
    store.recordUsage("/agy/1", { session: "chat:agy-1", offset: 4, model: "gemini-4-neon" }, "agy", [
      [makeCall("agy:5", 75 * MIN, 180_000), owner],
      [makeCall("agy:6", 80 * MIN, 35_000), owner],
    ]);
    sess = store.getSession("chat:agy-1")!;
    assert.equal(sess.compactions, 4);
    assert.deepEqual(sess.compactionTimes, [30 * MIN, 50 * MIN, 50 * MIN + 30_000, 80 * MIN]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction metrics: ring bounded to 20 timestamps and reset on runtime_session_id change or transcript reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "compaction-ring-"));
  const dbPath = join(dir, "station.db");
  const store = Store.open(dbPath);
  try {
    store.insertSession({
      key: "chat:ring", connect: "ember", runtime: "claude", profile: "cc",
      workspace: "/w", token: "tok-ring", ws: "W1", createdAt: 0, lastActiveAt: 0,
      runtimeSessionId: "rs-old",
    });

    for (let i = 1; i <= 25; i++) {
      store.noteCompacted("chat:ring", i * 10 * MIN);
    }
    let sess = store.getSession("chat:ring")!;
    assert.equal(sess.compactions, 25);
    assert.equal(sess.compactionTimes?.length, COMPACTION_TIMES_MAX);
    assert.equal(sess.compactionTimes?.[0], 6 * 10 * MIN);
    assert.equal(sess.compactionTimes?.[19], 25 * 10 * MIN);

    // Same runtime_session_id preserves compactions & compactionTimes
    store.setRuntimeSessionId("chat:ring", "rs-old");
    sess = store.getSession("chat:ring")!;
    assert.equal(sess.compactions, 25);
    assert.equal(sess.compactionTimes?.length, 20);

    // Different runtime_session_id resets both
    store.setRuntimeSessionId("chat:ring", "rs-new");
    sess = store.getSession("chat:ring")!;
    assert.equal(sess.compactions, undefined);
    assert.equal(sess.compactionTimes, undefined);

    // Record one and reset via setSessionRuntime(..., resetTranscript=true)
    store.noteCompacted("chat:ring", 100 * MIN);
    assert.equal(store.getSession("chat:ring")!.compactions, 1);
    store.setSessionRuntime("chat:ring", "codex", "cx", false, null, null, null, null, null, true);
    sess = store.getSession("chat:ring")!;
    assert.equal(sess.compactions, undefined);
    assert.equal(sess.compactionTimes, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction metrics: v13 DB creates session_compactions side table without widening sessions, and cleans up on delete", () => {
  const dir = mkdtempSync(join(tmpdir(), "compaction-v13-"));
  const dbPath = join(dir, "station.db");
  const initial = Store.open(dbPath);
  initial.close();

  // Simulate pre-migration v13 DB by dropping session_compactions side table
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TABLE IF EXISTS session_compactions");
  raw.close();

  const reopened = Store.open(dbPath);
  try {
    const cols = (reopened.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(!cols.includes("compaction_times"), "sessions table must not be widened with compaction_times");
    const side = reopened.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'session_compactions'").get();
    assert.ok(side !== undefined, "session_compactions side table restored on v13 open");

    // Non-positive timestamp must not pollute compactionTimes ring with 0
    reopened.insertSession({
      key: "chat:del-1", connect: "ember", runtime: "claude", profile: "cc",
      workspace: "/w", token: "tok-del", ws: "W1", createdAt: 0, lastActiveAt: 0,
    });
    reopened.noteCompacted("chat:del-1", 0);
    let sess = reopened.getSession("chat:del-1")!;
    assert.equal(sess.compactions, 1);
    assert.equal(sess.compactionTimes, undefined);

    reopened.noteCompacted("chat:del-1", 10 * MIN);
    assert.deepEqual(reopened.getSession("chat:del-1")!.compactionTimes, [10 * MIN]);
    reopened.deleteSession("chat:del-1");
    const leftover = reopened.db.prepare("SELECT times FROM session_compactions WHERE session = ?").get("chat:del-1");
    assert.equal(leftover, undefined, "session_compactions row cleaned up on deleteSession");
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
