import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CommaStats, nextPage, RevIndex, statsRowsOf, type StationRows } from "../src/comma/stats.ts";

const from = Date.UTC(2026, 10, 1);
const usage = (session: string) => ({ day: "2026-11-02", session, thread: 7, person: "ann@x", account: "cc", runtime: "claude", model: null, calls: 1, input: 10, output: 5 });
const given = (sessions: string[]): StationRows => ({ usage: { rows: sessions.map(usage), people: {} }, chats: [] });
const quiet = () => () => {};
const nothing = async () => ({ stations: [], unread: [] });

test("an existing statistics index resets Comma with distinct safe keys and later removes the right row", () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  const path = join(dir, "comma-stats.db");
  let stats: CommaStats | undefined;
  try {
    // An earlier station has stored full NUL-delimited keys and Comma has already held its old epoch.
    stats = CommaStats.at(dir, nothing, quiet);
    stats.close();
    stats = undefined;
    const db = new DatabaseSync(path);
    try {
      const put = db.prepare("INSERT INTO stats_index (key, source, kind, rev, json, removed) VALUES (?, 'stillfail', ?, ?, ?, 0)");
      let rev = 0;
      for (const [key, row] of statsRowsOf(given(["a", "b"]), "2026-11-01")) put.run(key, row.kind, ++rev, row.json);
      const meta = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
      meta.run("stats_index.rev", String(rev));
      meta.run("stats_index.epoch", "legacy-epoch");
      meta.run("task_index.epoch", "task-epoch");
    } finally { db.close(); }

    stats = CommaStats.at(dir, nothing, quiet);
    const reset = nextPage(stats.stats, { epoch: "legacy-epoch", through: 2 });
    assert.ok(reset?.reset, "a receiver that held the old keys must clear and rebuild its copy");
    assert.equal(stats.tasks.epoch(), "task-epoch.gc1", "the task index also resets for earlier pruned tombstones");
    assert.equal(nextPage(stats.tasks, { epoch: "task-epoch", through: 0 })?.reset, true);
    const sent = reset.rows as { key: string; row: { session: string } }[];
    assert.equal(sent.length, 2);
    assert.equal(new Set(sent.map((row) => row.key)).size, 2);
    assert.ok(sent.every((row) => !row.key.includes("\0") && Buffer.byteLength(row.key) <= 512));
    const b = sent.find((row) => row.row.session === "b")!.key;
    const remote = new Map(sent.map((row) => [row.key, row.row.session]));

    assert.deepEqual(stats.apply([given(["a"])], [], from), { stats: 1, tasks: 0 });
    const changed = nextPage(stats.stats, { epoch: reset.epoch, through: reset.through });
    assert.ok(changed && !changed.reset);
    assert.deepEqual(changed.rows.map((row) => [row.key, row.removed]), [[b, true]]);
    for (const row of changed.rows) if (row.removed) remote.delete(row.key);
    assert.deepEqual([...remote.values()], ["a"]);
    const epoch = reset.epoch;
    stats.close();
    stats = CommaStats.at(dir, nothing, quiet);
    assert.equal(stats.stats.epoch(), epoch, "restart does not reset the repaired index again");
    const legacy = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal((legacy.prepare("SELECT value FROM meta WHERE key = 'stats_index.epoch'").get() as { value: string }).value, "legacy-epoch");
    } finally { legacy.close(); }
  } finally { stats?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a reset spanning pages gives each statistic a stable key Comma can store", () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  const stats = CommaStats.at(dir, nothing, quiet);
  try {
    const sessions = [...Array.from({ length: 205 }, (_, i) => `session-${i}`), "long-" + "x".repeat(800)];
    stats.apply([given(sessions)], [], from);
    let held: { epoch: string | null; through: number } = { epoch: "old", through: 0 };
    const remote = new Map<string, string>();
    let pages = 0;
    for (let page = nextPage(stats.stats, held); page !== null; page = nextPage(stats.stats, held)) {
      if (page.reset) remote.clear();
      assert.equal(page.reset, pages === 0);
      for (const row of page.rows) {
        assert.ok(typeof row.key === "string" && !row.key.includes("\0") && Buffer.byteLength(row.key) <= 512);
        assert.equal(remote.has(row.key), false);
        remote.set(row.key, row.row.session);
      }
      held = { epoch: page.epoch, through: page.through };
      pages++;
    }
    assert.ok(pages > 1);
    assert.deepEqual(new Set(remote.values()), new Set(sessions));
    const removed = [...remote].find(([, session]) => session === sessions[1])![0];
    stats.apply([given(sessions.filter((session) => session !== sessions[1]))], [], from);
    const page = nextPage(stats.stats, held);
    assert.deepEqual(page?.rows.map((row) => [row.key, row.removed]), [[removed, true]]);
  } finally { stats.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a row written by an earlier station is sent and retained after handover", () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  const stats = CommaStats.at(dir, nothing, quiet);
  try {
    stats.apply([given(["a"])], [], from);
    const first = nextPage(stats.stats, { epoch: null, through: 0 })!;
    const older = new DatabaseSync(join(dir, "comma-stats.db"));
    try {
      const [key, row] = [...statsRowsOf(given(["b"]), "2026-11-01")][0]!;
      const rev = stats.stats.rev() + 1;
      older.prepare("INSERT INTO stats_index (key, source, kind, rev, json, removed) VALUES (?, 'stillfail', ?, ?, ?, 0)").run(key, row.kind, rev, row.json);
      older.prepare("UPDATE meta SET value = ? WHERE key = 'stats_index.rev'").run(String(rev));
    } finally { older.close(); }
    const next = nextPage(stats.stats, { epoch: first.epoch, through: first.through });
    assert.equal(next?.rows[0]?.row.session, "b");
    assert.notEqual(next?.rows[0]?.key, first.rows[0]?.key);
    assert.deepEqual(stats.apply([given(["a", "b"])], [], from), { stats: 0, tasks: 0 });
  } finally { stats.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("cold-cache batched RevIndex.write covers IN(500) chunks, <=8 tail, cut() bounds, NUL/surrogate/FFFD keys, and non-numeric tombstones", () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  try {
    // 1. Seed 1,203 task rows on disk, then open a fresh cold CommaStats so candidates=() => [] hits 2x IN(500) + tail(203),
    //    followed by a 7-key cold lookup hitting the <=8 single-key tail, and verify exact rev order against an unindexed apply.
    const chats = Array.from({ length: 1203 }, (_, i) => ({
      thread: i + 1,
      surface: "stillfail",
      title: i === 0 ? "😀".repeat(65) : i === 1 ? "a".repeat(120) : `chat-${i}`,
      state: "all_done",
      creator: { ref: "ann@x", name: null, email: "ann@x", via: "cloud" },
      createdAt: from,
      lastActiveAt: from + i,
      archived: false,
      agents: [{ runtime: "claude", model: "opus" }],
    }));
    const rows = Array.from({ length: 30 }, (_, i) => usage(`s-${i}`));
    const station1: StationRows = { usage: { rows, people: {} }, chats };
    const idxPath = join(dir, "c1.db");
    const basePath = join(dir, "c2.db");
    const seed1 = new CommaStats(idxPath, nothing, quiet);
    const seed2 = new CommaStats(basePath, nothing, quiet);
    try {
      assert.deepEqual(seed1.apply([station1], [], from, true), { stats: 1233, tasks: 1203 });
      assert.deepEqual(seed2.apply([station1], [], from, true), { stats: 1233, tasks: 1203 });
    } finally {
      seed1.close();
      seed2.close();
    }

    // Reopen cold so `#known` is empty: chats-only apply (`candidates = () => []`) executes 2x IN(500) + tail(203).
    const idx = new CommaStats(idxPath, nothing, quiet);
    const base = new CommaStats(basePath, nothing, quiet);
    try {
      assert.deepEqual(idx.apply([{ chats }], [], from, false), { stats: 0, tasks: 0 });
      // Modify 2 chats across chunk boundaries (index 5 and index 1198) + add 7 new chats after invalidating cache (<=8 tail).
      const updatedChats = chats.map((c, i) => (i === 5 || i === 1198 ? { ...c, title: `updated-${i}` } : c));
      idx.stats.invalidateCache();
      assert.deepEqual(idx.apply([{ chats: updatedChats }], [], from, false), { stats: 2, tasks: 2 });
      assert.deepEqual(base.apply([{ usage: { rows, people: {} }, chats: updatedChats }], [], from, true), { stats: 2, tasks: 2 });
      assert.deepEqual(idx.stats.since(0, 2000), base.stats.since(0, 2000));
      assert.deepEqual(idx.tasks.since(0, 2000), base.tasks.since(0, 2000));

      // <=8 missing keys cold path
      const extra7 = Array.from({ length: 7 }, (_, i) => ({
        thread: 2000 + i,
        surface: "stillfail",
        title: `extra-${i}`,
        state: "all_done",
        creator: null,
        createdAt: from,
        lastActiveAt: from + i,
        archived: false,
        agents: [],
      }));
      assert.deepEqual(idx.apply([{ chats: [...updatedChats, ...extra7] }], [], from, false), { stats: 7, tasks: 7 });
      assert.deepEqual(base.apply([{ usage: { rows, people: {} }, chats: [...updatedChats, ...extra7] }], [], from, true), { stats: 7, tasks: 7 });
      assert.deepEqual(idx.stats.since(0, 2000), base.stats.since(0, 2000));

      // Check emoji title truncation (65 astral code points -> UTF-16 length 130 > 120, code points 65 <= 120 -> kept intact).
      const emojiTask = JSON.parse(idx.tasks.since(0, 10).find((r) => r.key === "1")!.json);
      assert.equal(emojiTask.title, "😀".repeat(65));
      const exactAsciiTask = JSON.parse(idx.tasks.since(0, 10).find((r) => r.key === "2")!.json);
      assert.equal(exactAsciiTask.title, "a".repeat(120));
    } finally {
      idx.close();
      base.close();
    }

    // 2. Direct RevIndex test: lone surrogate, literal U+FFFD, raw invalid UTF-8 blob key, and non-numeric tombstones.
    const index = new CommaStats(join(dir, "edge.db"), nothing, quiet);
    try {
      const edgeDb = new DatabaseSync(join(dir, "edge.db"));
      try {
        // Insert raw invalid UTF-8 key (0x80) and non-numeric tombstones.
        edgeDb.prepare("INSERT INTO task_index (key, source, kind, rev, json, removed) VALUES (CAST(X'80' AS TEXT), 'stillfail', 'task', 1, '{\"drop\":true}', 0)").run();
        edgeDb.prepare("INSERT INTO task_index (key, source, kind, rev, json, removed) VALUES ('tomb-str', 'stillfail', 'task', 2, '{\"v\":1}', 'other')").run();
        edgeDb.prepare("INSERT INTO task_index (key, source, kind, rev, json, removed) VALUES ('tomb-neg', 'stillfail', 'task', 3, '{\"v\":1}', -1)").run();
        edgeDb.prepare("INSERT INTO task_index (key, source, kind, rev, json, removed) VALUES ('active-str0', 'stillfail', 'task', 4, '{\"v\":1}', '0')").run();
        edgeDb.prepare("INSERT INTO meta (key, value) VALUES ('task_index.rev', '4')").run();
      } finally { edgeDb.close(); }

      const m = new Map<string, { kind: string; json: string }>([
        ["k\0a", { kind: "task", json: '{"v":1}' }],
        ["sur\uD800key", { kind: "task", json: '{"v":2}' }],
        ["fffd\uFFFDkey", { kind: "task", json: '{"v":3}' }],
        ["tomb-str", { kind: "task", json: '{"v":1}' }],
        ["tomb-neg", { kind: "task", json: '{"v":1}' }],
        ["active-str0", { kind: "task", json: '{"v":1}' }],
      ]);
      // tomb-str & tomb-neg must be restored (+2), k\0a / sur / fffd inserted (+3), active-str0 unchanged (+0), raw 0x80 tombstoned (+1) => 6 changes.
      assert.equal(index.tasks.write(m, (row) => row.drop === true), 6);
      assert.equal(index.tasks.write(m, (row) => row.drop === true), 0);
      assert.equal(index.tasks.write(m, () => false, () => []), 0);
    } finally { index.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CommaStats.build yields during large row construction and aborts cleanly when valid() turns false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  try {
    const chats = Array.from({ length: 4500 }, (_, i) => ({
      thread: i + 1,
      surface: "stillfail",
      title: `task-${i}`,
      state: "working",
      creator: null,
      createdAt: from,
      lastActiveAt: from + i,
      archived: false,
      agents: [],
    }));
    let keepValid = true;
    let yieldsSeen = 0;
    let done = false;
    const stats = new CommaStats(join(dir, "yield.db"), async () => ({ stations: [{ chats }], unread: [], valid: () => keepValid }), quiet);
    try {
      const tick = () => {
        yieldsSeen++;
        if (!done) setImmediate(tick);
      };
      setImmediate(tick);
      stats.build(false);
      await stats.settled();
      done = true;
      assert.ok(yieldsSeen >= 2, `expected >=2 event-loop yields while building 4500 rows, saw ${yieldsSeen}`);
      assert.equal(stats.tasks.rev(), 4500);

      // Now invalidate mid-build on the first yield: nothing new should be written.
      const revBefore = stats.tasks.rev();
      const chats2 = chats.map((c) => ({ ...c, title: `changed-${c.thread}` }));
      const stats2 = new CommaStats(join(dir, "yield.db"), async () => ({
        stations: [{ chats: chats2 }],
        unread: [],
        valid: () => keepValid,
      }), quiet);
      try {
        setImmediate(() => { keepValid = false; });
        stats2.build(false);
        await stats2.settled();
        assert.equal(stats2.tasks.rev(), revBefore);
      } finally { stats2.close(); }
    } finally { done = true; stats.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("RevIndex active cache invalidates on external connection writes, same-connection SQL writes, and transaction rollback, and preserves rowid tombstone order after restore", () => {
  const dir = mkdtempSync(join(tmpdir(), "comma-stats-keys-"));
  const dbPath = join(dir, "cache.db");
  const db = new DatabaseSync(dbPath);
  const other = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const stats = new CommaStats(dbPath, nothing, quiet);
    try {
      // 1. Seed a, b, c (rowids 1, 2, 3) -> warm cache
      const m1 = new Map([
        ["a", { kind: "task", json: '{"v":1}' }],
        ["b", { kind: "task", json: '{"v":1}' }],
        ["c", { kind: "task", json: '{"v":1}' }],
      ]);
      assert.equal(stats.tasks.write(m1, () => true), 3);
      assert.equal(stats.tasks.write(m1, () => true), 0);

      // 2. External connection modifies 'b' -> cache must detect via PRAGMA data_version
      other.prepare("UPDATE task_index SET json = '{\"v\":99}', rev = 4 WHERE key = 'b'").run();
      other.prepare("UPDATE meta SET value = '4' WHERE key = 'task_index.rev'").run();
      assert.equal(stats.tasks.write(m1, () => true), 1, "external edit detected and overwritten");
      assert.equal(stats.tasks.rev(), 5);

      // 3. Restore tombstone 'a' (older rowid 1 < rowid 3) then drop both 'a' and 'c':
      //    tombstone rev order must be ascending rowid ('a' before 'c'), matching SQLite ORDER BY rowid!
      const withoutA = new Map([
        ["b", { kind: "task", json: '{"v":1}' }],
        ["c", { kind: "task", json: '{"v":1}' }],
      ]);
      assert.equal(stats.tasks.write(withoutA, () => true), 1); // 'a' tombstoned (rev 6)
      assert.equal(stats.tasks.write(m1, () => true), 1); // 'a' restored at old rowid 1 (rev 7)
      const onlyB = new Map([["b", { kind: "task", json: '{"v":1}' }]]);
      assert.equal(stats.tasks.write(onlyB, () => true), 2); // 'a' and 'c' tombstoned (revs 8, 9)
      const tombstones = stats.tasks.since(7, 10);
      assert.deepEqual(tombstones.map((r) => [r.key, r.removed]), [["a", true], ["c", true]]);
    } finally { stats.close(); }

    // 4. Same-connection raw SQL write + sibling RevIndex write (must NOT wash away unsanctioned delta) + rollback invalidation
    const db2 = new DatabaseSync(join(dir, "raw.db"));
    try {
      db2.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      const statsIdx = new RevIndex(db2, "stats_index");
      const tasksIdx = new RevIndex(db2, "task_index");
      const ms = new Map([["s1", { kind: "usage", json: '{"v":1}' }]]);
      const mt = new Map([["k1", { kind: "task", json: '{"v":1}' }]]);
      assert.equal(statsIdx.write(ms, () => true), 1);
      assert.equal(tasksIdx.write(mt, () => true), 1);

      // Repro A: unsanctioned raw SQL edit on stats_index, followed by sibling tasksIdx.write() -> statsIdx must still detect it!
      db2.prepare("UPDATE stats_index SET json = '{\"v\":99}' WHERE key = 's1'").run();
      assert.equal(tasksIdx.write(new Map([["k1", { kind: "task", json: '{"v":2}' }]]), () => true), 1);
      assert.equal(statsIdx.write(ms, () => true), 1, "sibling RevIndex.write must not mask unsanctioned raw SQL edit");

      // Repro B: outer BEGIN -> unsanctioned raw SQL writes v7 -> write(v7) returns 0 -> ROLLBACK -> next write(v7) must return 1!
      const mt7 = new Map([["k1", { kind: "task", json: '{"v":7}' }]]);
      db2.exec("BEGIN");
      db2.prepare("UPDATE task_index SET json = '{\"v\":7}' WHERE key = 'k1'").run();
      assert.equal(tasksIdx.write(mt7, () => true), 0);
      db2.exec("ROLLBACK");
      assert.equal(tasksIdx.write(mt7, () => true), 1, "uncommitted cache inside rolled-back outer transaction must fail closed");

      // Normal rollback after write -> rev rolls back -> cache invalidates!
      db2.exec("BEGIN");
      const mt8 = new Map([["k1", { kind: "task", json: '{"v":8}' }]]);
      assert.equal(tasksIdx.write(mt8, () => true), 1);
      db2.exec("ROLLBACK");
      assert.equal(tasksIdx.write(mt8, () => true), 1, "rolled-back write must be re-applied after ROLLBACK");
    } finally { db2.close(); }
  } finally {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
