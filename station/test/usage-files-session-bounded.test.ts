// usage_files_by_session / usage_files_session_by_path (station/src/store/usage-files-session.ts):
// verifies 0-row startup on stores > 64 usage_files rows, exact chatPage("usage_files") fallback while backfilling,
// bounded 64-row backfill via `buildUsageFilesSession`, O(log N) trigger maintenance across every SQLite write form
// (INSERT, ON CONFLICT DO UPDATE, INSERT OR REPLACE, UPDATE session/path/NULL, DELETE), and EXPLAIN QUERY PLAN proof
// of zero full-table scan and zero TEMP B-TREE sort on `usage_files`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { chatPage } from "../src/store/handover.ts";
import { buildUsageFilesSession } from "../src/store/legacy-said-builder.ts";
import { Store } from "../src/store/store.ts";
import { BATCH, USAGE_FILES_PAGE_INDEXED } from "../src/store/usage-files-session.ts";
import { usageFilesSessionReady, usageFilesSessionStep } from "./reference/backfill/usage-files-session.ts";

const put = (
  db: DatabaseSync,
  path: string,
  session: string | null,
  offset = 100,
  verb = "INSERT",
) =>
  db
    .prepare(`${verb} INTO usage_files (path, session, offset, model) VALUES (?, ?, ?, 'm1')`)
    .run(path, session, offset);

const fill = (db: DatabaseSync, n: number) => {
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const sess = i % 5 === 0 ? null : `s${i % 4}`;
    put(db, `/tmp/transcript-${String(i).padStart(4, "0")}.jsonl`, sess, 100 + i);
  }
  db.exec("COMMIT");
};

const dropLookup = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER usage_files_session_add;
    DROP TRIGGER usage_files_session_change;
    DROP TRIGGER usage_files_session_drop;
    DROP TRIGGER usage_files_session_path_add;
    DROP TRIGGER usage_files_session_path_drop;
    DROP TRIGGER usage_files_session_path_change;
    DROP TABLE usage_files_by_session;
    DROP TABLE usage_files_session_by_path;
    DROP TABLE usage_files_session_meta;
  `);

function oldStore(path: string, n: number) {
  const store = Store.open(path);
  try {
    fill(store.db, n);
    dropLookup(store.db);
  } finally {
    store.close();
  }
}

const meta = (db: DatabaseSync): Record<string, unknown> => ({
  ...db.prepare("SELECT complete, cursor, end_id FROM usage_files_session_meta WHERE id = 1").get(),
});
const bySession = (db: DatabaseSync) =>
  db.prepare("SELECT session, path FROM usage_files_by_session ORDER BY session, path").all().map((r) => ({ ...r }));
const byPath = (db: DatabaseSync) =>
  db.prepare("SELECT session, path FROM usage_files_session_by_path ORDER BY session, path").all().map((r) => ({ ...r }));
const expectedRows = (db: DatabaseSync) =>
  db
    .prepare("SELECT session, path FROM usage_files WHERE path IS NOT NULL AND session IS NOT NULL ORDER BY session, path")
    .all()
    .map((r) => ({ ...r }));

const allPagesForSession = (db: DatabaseSync, session: string, limit: number) => {
  const out: Record<string, unknown>[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const page = chatPage(db, "usage_files", session, after, limit);
    if (page.length === 0) break;
    out.push(...page.map((r) => ({ ...r })));
    after = String(page.at(-1)!.path);
    if (page.length < limit) break;
  }
  return out;
};

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-files-session-"));
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a store of at most BATCH usage_files populates usage_files_by_session immediately at open", withDir((dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, BATCH);
  const store = Store.open(path);
  try {
    assert.deepEqual(meta(store.db), { complete: 1, cursor: null, end_id: null });
    assert.equal(usageFilesSessionReady(store.db), true);
    assert.deepEqual(bySession(store.db), expectedRows(store.db));
    assert.deepEqual(byPath(store.db), expectedRows(store.db));
  } finally {
    store.close();
  }
}));

test("a larger old store falls back cleanly during bounded 64-row backfill and switches to indexed chatPage once complete", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, 200);
  const store = Store.open(path);
  let builder: ReturnType<typeof buildUsageFilesSession> | null = null;
  try {
    const end = (store.db.prepare("SELECT MAX(rowid) AS m FROM usage_files").get() as { m: number }).m;
    assert.deepEqual(meta(store.db), { complete: 0, cursor: null, end_id: end });
    assert.deepEqual(bySession(store.db), [], "opening copies 0 rows on >64-row stores");
    assert.equal(usageFilesSessionReady(store.db), false);

    // Before backfill completes, chatPage falls back to the original query and returns exact paginated results.
    const expectedS1Before = store.db
      .prepare("SELECT * FROM usage_files WHERE session = 's1' ORDER BY path")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(allPagesForSession(store.db, "s1", 7), expectedS1Before);

    assert.deepEqual(usageFilesSessionStep(store.db), { done: false, visited: BATCH });
    assert.equal(usageFilesSessionReady(store.db), false);

    // Concurrent writes while backfilling: triggers keep both tables consistent and fallback still sees all rows.
    put(store.db, "/tmp/transcript-new.jsonl", "s1", 999);
    store.db.prepare("UPDATE usage_files SET session = 's1' WHERE path = '/tmp/transcript-0005.jsonl'").run();
    store.db.prepare("UPDATE usage_files SET session = 's2' WHERE path = '/tmp/transcript-0001.jsonl'").run();
    store.db.prepare("DELETE FROM usage_files WHERE path IN ('/tmp/transcript-0009.jsonl', '/tmp/transcript-0161.jsonl')").run();

    const expectedS1During = store.db
      .prepare("SELECT * FROM usage_files WHERE session = 's1' ORDER BY path")
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(allPagesForSession(store.db, "s1", 7), expectedS1During);

    const previous = Promise.withResolvers<void>();
    builder = buildUsageFilesSession(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(usageFilesSessionReady(store.db), true);
    assert.deepEqual(bySession(store.db), expectedRows(store.db));
    assert.deepEqual(byPath(store.db), expectedRows(store.db));

    // After completion, chatPage uses usage_files_by_session and matches exact pagination across every session.
    for (const sess of ["s0", "s1", "s2", "s3", "missing-session"]) {
      const exp = store.db
        .prepare("SELECT * FROM usage_files WHERE session = ? ORDER BY path")
        .all(sess)
        .map((r) => ({ ...r }));
      assert.deepEqual(allPagesForSession(store.db, sess, 7), exp, `indexed pagination for ${sess}`);
    }

    // Verify EXPLAIN QUERY PLAN uses PK range seek on usage_files_by_session with zero SCAN and zero TEMP B-TREE.
    const plan = store.db
      .prepare(`EXPLAIN QUERY PLAN ${USAGE_FILES_PAGE_INDEXED}`)
      .all("s1", "", 500) as { detail: string }[];
    const details = plan.map((p) => p.detail).join(" | ");
    assert.equal(details.includes("SCAN usage_files"), false, `unexpected table scan in query plan: ${details}`);
    assert.equal(details.includes("USE TEMP B-TREE"), false, `unexpected temp B-tree sort in query plan: ${details}`);
    assert.equal(details.includes("SEARCH k USING PRIMARY KEY"), true, `expected PK seek on usage_files_by_session: ${details}`);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("every way usage_files is written keeps usage_files_by_session and usage_files_session_by_path in sync", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  const same = (what: string) => {
    const exp = expectedRows(db);
    assert.deepEqual(bySession(db), exp, `${what} (by_session)`);
    assert.deepEqual(byPath(db), exp, `${what} (by_path)`);
  };
  try {
    put(db, "/a.jsonl", "s1", 10);
    put(db, "/b.jsonl", null, 20);
    put(db, "/c.jsonl", "s2", 30);
    same("inserted");

    db.prepare("UPDATE usage_files SET session = 's1' WHERE path = '/b.jsonl'").run();
    same("NULL session -> s1");
    db.prepare("UPDATE usage_files SET session = 's3' WHERE path = '/a.jsonl'").run();
    same("session reassigned");
    db.prepare("UPDATE usage_files SET session = NULL WHERE path = '/c.jsonl'").run();
    same("session cleared to NULL");
    db.prepare("UPDATE usage_files SET path = '/a2.jsonl' WHERE path = '/a.jsonl'").run();
    same("path renamed");
    db.prepare(
      "INSERT INTO usage_files (path, session, offset, model) VALUES ('/a2.jsonl', 's4', 500, 'm2') ON CONFLICT(path) DO UPDATE SET session = excluded.session, offset = excluded.offset",
    ).run();
    same("ON CONFLICT DO UPDATE session");
    put(db, "/a2.jsonl", "s5", 600, "INSERT OR REPLACE");
    same("INSERT OR REPLACE changing session");
    put(db, "/a2.jsonl", null, 700, "INSERT OR REPLACE");
    same("INSERT OR REPLACE clearing session to NULL");
    db.prepare("DELETE FROM usage_files WHERE path = '/b.jsonl'").run();
    same("deleted");
  } finally {
    store.close();
  }
});
