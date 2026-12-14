import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { ensureLogNumberIndex, ensureSaid, ensureSaidOnOpen, MIGRATIONS, readSchemaSnapshot } from "../src/db/schema.ts";

const ST = "ws/maple";

function openBase(): NodeSql {
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  for (const m of MIGRATIONS) sql.exec(m);
  return sql;
}

function putEntry(sql: NodeSql, thread: number, n: number, body: Record<string, unknown>): void {
  sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [ST, thread, n, JSON.stringify(body)]);
}

function saidRows(sql: NodeSql, thread: number): Array<[number, number, number | null, string]> {
  return sql
    .all("SELECT seq, n, at, text FROM said WHERE station = ? AND thread = ? ORDER BY seq", [ST, thread])
    .map((r) => [Number(r[0]), Number(r[1]), r[2] === null ? null : Number(r[2]), String(r[3])]);
}

test("said_drop covering subquery preserves exact said semantics across message and edit deletions", () => {
  const sql = openBase();
  ensureSaid(sql);

  // Message 1 with two edits (3 and 5), plus message 2 with no edits.
  putEntry(sql, 7, 1, { kind: "message", at: 100, text: "v0" });
  putEntry(sql, 7, 2, { kind: "message", at: 200, text: "plain" });
  putEntry(sql, 7, 3, { kind: "edit", target: 1, text: "v1" });
  putEntry(sql, 7, 5, { kind: "edit", target: 1, text: "v2" });
  assert.deepEqual(saidRows(sql, 7), [
    [1, 5, 100, "v2"],
    [2, 2, 200, "plain"],
  ]);

  // 1) Delete older edit (n=3): latest edit (n=5) still wins, said unchanged.
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 3]);
  assert.deepEqual(saidRows(sql, 7), [
    [1, 5, 100, "v2"],
    [2, 2, 200, "plain"],
  ]);

  // Re-add n=3 and delete latest edit (n=5): reverts to n=3 ("v1") with original message's `at`.
  putEntry(sql, 7, 3, { kind: "edit", target: 1, text: "v1" });
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 5]);
  assert.deepEqual(saidRows(sql, 7), [
    [1, 3, 100, "v1"],
    [2, 2, 200, "plain"],
  ]);

  // 2) Delete remaining edit (n=3): reverts to original message (n=1, "v0").
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 3]);
  assert.deepEqual(saidRows(sql, 7), [
    [1, 1, 100, "v0"],
    [2, 2, 200, "plain"],
  ]);

  // 3) Delete original message (n=1) while an edit (n=6) exists: edit remains (at becomes NULL when rebuilt).
  putEntry(sql, 7, 6, { kind: "edit", target: 1, text: "v3" });
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 1]);
  assert.deepEqual(saidRows(sql, 7), [
    [1, 6, 100, "v3"],
    [2, 2, 200, "plain"],
  ]);

  // Delete n=6 as well: seq=1 is completely gone from said.
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 6]);
  assert.deepEqual(saidRows(sql, 7), [[2, 2, 200, "plain"]]);

  // 4) Delete original message with no edits (n=2): removed from said.
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 7, 2]);
  assert.deepEqual(saidRows(sql, 7), []);
  sql.close();
});

test("legacy 3-col entry_edit and legacy said_drop upgrade smoothly on empty and non-empty DBs with 0 writes on reopen", () => {
  const legacyDrop = `
    CREATE TRIGGER said_drop AFTER DELETE ON entry WHEN (json_extract(old.json, '$.kind') = 'message' OR (json_extract(old.json, '$.kind') = 'edit' AND json_type(old.json, '$.target') = 'integer'))
    BEGIN
      DELETE FROM said WHERE station = old.station AND thread = old.thread AND seq = (CASE json_extract(old.json, '$.kind') WHEN 'message' THEN old.n ELSE json_extract(old.json, '$.target') END) AND n = old.n;
      INSERT INTO said (station, thread, seq, n, at, text)
      SELECT * FROM (
        SELECT e.station, e.thread, e.n AS seq, e.n, (CASE json_extract(e.json, '$.kind') WHEN 'message' THEN json_extract(e.json, '$.at') END), coalesce(CASE json_type(e.json, '$.text') WHEN 'text' THEN json_extract(e.json, '$.text') END, '') FROM entry e
        WHERE e.station = old.station AND e.thread = old.thread AND e.n = (CASE json_extract(old.json, '$.kind') WHEN 'message' THEN old.n ELSE json_extract(old.json, '$.target') END) AND json_extract(e.json, '$.kind') = 'message'
        UNION ALL
        SELECT e.station, e.thread, json_extract(e.json, '$.target'), e.n, NULL, coalesce(CASE json_type(e.json, '$.text') WHEN 'text' THEN json_extract(e.json, '$.text') END, '') FROM entry e
        WHERE e.station = old.station AND e.thread = old.thread AND json_extract(e.json, '$.target') = (CASE json_extract(old.json, '$.kind') WHEN 'message' THEN old.n ELSE json_extract(old.json, '$.target') END) AND json_extract(e.json, '$.kind') = 'edit'
      )
      WHERE NOT EXISTS (SELECT 1 FROM said WHERE station = old.station AND thread = old.thread AND seq = (CASE json_extract(old.json, '$.kind') WHEN 'message' THEN old.n ELSE json_extract(old.json, '$.target') END))
      ORDER BY 4
      ON CONFLICT (station, thread, seq) DO UPDATE SET text = CASE WHEN excluded.n >= said.n THEN excluded.text ELSE said.text END, n = max(said.n, excluded.n), at = coalesce(excluded.at, said.at);
    END;
  `;

  // A) Empty entry table: cold open upgrades both said_drop and entry_edit immediately.
  const emptySql = openBase();
  ensureSaid(emptySql);
  emptySql.exec(`
    DROP INDEX entry_edit;
    CREATE INDEX entry_edit ON entry (station, thread, json_extract(json, '$.target')) WHERE json_extract(json, '$.kind') = 'edit';
    DROP TRIGGER said_drop;
    ${legacyDrop}
  `);
  const emptyDeferred = ensureSaidOnOpen(emptySql, readSchemaSnapshot(emptySql));
  assert.deepEqual(emptyDeferred, []);
  const emptyEditDdl = String(emptySql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0]?.[0] ?? "");
  assert.ok(emptyEditDdl.includes("json_extract(json, '$.kind')) WHERE"), `expected upgraded entry_edit: ${emptyEditDdl}`);
  const emptyDropDdl = String(emptySql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'said_drop'")[0]?.[0] ?? "");
  assert.ok(emptyDropDdl.includes("e.n IN ("), `expected upgraded said_drop: ${emptyDropDdl}`);
  emptySql.close();

  // B) Non-empty entry table: cold open upgrades said_drop without clearing said, defers entry_edit,
  //    DELETE still works during deferred window, background step upgrades entry_edit, reopen does 0 writes.
  const sql = openBase();
  ensureSaid(sql);
  putEntry(sql, 9, 1, { kind: "message", at: 10, text: "keep-me" });
  putEntry(sql, 9, 2, { kind: "edit", target: 1, text: "keep-edited" });
  putEntry(sql, 9, 3, { kind: "message", at: 20, text: "other" });
  sql.exec(`
    DROP INDEX entry_edit;
    CREATE INDEX entry_edit ON entry (station, thread, json_extract(json, '$.target')) WHERE json_extract(json, '$.kind') = 'edit';
    DROP TRIGGER said_drop;
    ${legacyDrop}
  `);

  const deferred = ensureSaidOnOpen(sql, readSchemaSnapshot(sql));
  assert.deepEqual(deferred, ["entry_edit"]);
  // `said` data is preserved (never cleared or backfilled).
  assert.deepEqual(saidRows(sql, 9), [
    [1, 2, 10, "keep-edited"],
    [3, 3, 20, "other"],
  ]);
  // `said_drop` is upgraded immediately, while `entry_edit` is still legacy 3-col until background step.
  const dropAfterOpen = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'said_drop'")[0]?.[0] ?? "");
  assert.ok(dropAfterOpen.includes("e.n IN ("), `said_drop upgraded on open: ${dropAfterOpen}`);
  const editBeforeStep = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0]?.[0] ?? "");
  assert.ok(!editBeforeStep.includes("json_extract(json, '$.kind')) WHERE"), `entry_edit deferred on non-empty open: ${editBeforeStep}`);

  // Deleting an entry during the deferred window gracefully falls back without INDEXED BY errors.
  sql.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 9, 3]);
  assert.deepEqual(saidRows(sql, 9), [[1, 2, 10, "keep-edited"]]);

  // Background deferred step upgrades entry_edit in place.
  ensureLogNumberIndex(sql, "entry_edit", true);
  const editAfterStep = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0]?.[0] ?? "");
  assert.ok(editAfterStep.includes("json_extract(json, '$.kind')) WHERE"), `entry_edit upgraded in background: ${editAfterStep}`);

  // Reopen after full upgrade performs 0 writes.
  let writes = 0;
  const origExec = sql.exec.bind(sql);
  const origRun = sql.run.bind(sql);
  sql.exec = (q: string) => {
    writes++;
    origExec(q);
  };
  sql.run = (q: string, p?: readonly never[]) => {
    writes++;
    return origRun(q, p);
  };
  const reopenDeferred = ensureSaidOnOpen(sql, readSchemaSnapshot(sql));
  assert.deepEqual(reopenDeferred, []);
  assert.equal(writes, 0, "reopening upgraded DB must perform 0 writes");
  sql.close();
});

test("said_drop edit subquery uses COVERING INDEX entry_edit and avoids O(N) thread scan", () => {
  const sql = openBase();
  ensureSaid(sql);

  // Verify EXPLAIN QUERY PLAN for the exact edit subquery inside said_drop.
  const plan = sql
    .all(
      `EXPLAIN QUERY PLAN
       SELECT e.station, e.thread, json_extract(e.json, '$.target'), e.n, NULL,
              coalesce(CASE json_type(e.json, '$.text') WHEN 'text' THEN json_extract(e.json, '$.text') END, '')
       FROM entry e
       WHERE e.station = ? AND e.thread = ? AND e.n IN (
         SELECT e2.n FROM entry e2
         WHERE e2.station = ? AND e2.thread = ?
           AND json_extract(e2.json, '$.target') = ?
           AND json_extract(e2.json, '$.kind') = 'edit'
       )`,
      [ST, 1, ST, 1, 10],
    )
    .map((r) => String(r[3]))
    .join("\n");
  assert.match(plan, /USING COVERING INDEX entry_edit/, `expected COVERING INDEX entry_edit, got:\n${plan}`);

  // Verify EXPLAIN bytecode of DELETE on entry references entry_edit (not scanning entry PK for edits).
  const rootPageRow = sql.all("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0];
  assert.ok(rootPageRow, "entry_edit exists in sqlite_master");
  const entryEditRoot = Number(rootPageRow[0]);
  const explain = sql.all("EXPLAIN DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 1, 10]);
  const opensEntryEdit = explain.some((r) => String(r[1]) === "OpenRead" && Number(r[3]) === entryEditRoot);
  assert.ok(opensEntryEdit, "DELETE trigger bytecode must open entry_edit index");

  // Scale check: deleting 50 tail rows from a 50-row thread vs a 2000-row thread stays O(log N).
  const measureDeletes = (total: number): number => {
    const db = openBase();
    ensureSaid(db);
    db.exec("BEGIN");
    for (let i = 1; i <= total; i++) {
      putEntry(db, 1, i, { kind: "message", at: i, text: `msg-${i}` });
    }
    db.exec("COMMIT");
    const t0 = performance.now();
    db.exec("BEGIN");
    for (let i = total; i > total - 50; i--) {
      db.run("DELETE FROM entry WHERE station = ? AND thread = ? AND n = ?", [ST, 1, i]);
    }
    db.exec("COMMIT");
    const ms = performance.now() - t0;
    db.close();
    return ms;
  };

  // Warm up JIT/SQLite once, then compare 50 vs 2000.
  measureDeletes(50);
  const smallMs = measureDeletes(50);
  const largeMs = measureDeletes(2000);
  // With O(N) scan on 2000 rows, 50 deletes scans ~100,000 rows (>50ms); with covering index, <10ms.
  assert.ok(largeMs < Math.max(smallMs * 10, 50), `2000-row tail deletes (${largeMs.toFixed(2)}ms) scaled linearly vs 50-row (${smallMs.toFixed(2)}ms)`);
  sql.close();
});
