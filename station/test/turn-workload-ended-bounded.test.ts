// turn_workload_ended / turn_workload_by_id (station/src/store/turn-workload-ended.ts):
// verifies 0-row startup on stores > 64 turns, bounded 64-row backfill via `buildTurnWorkloadEnded`,
// O(log N) trigger maintenance across every SQLite write form (INSERT, INSERT OR REPLACE, UPDATE of
// id/session_key/kind/started_at/ended_at, UPDATE OR REPLACE, DELETE, NULL id, title/zero-duration exclusions),
// EXPLAIN QUERY PLAN proof of zero `turns` lookups on the covering path, and `stillfail-pion` parity
// across both fast-path (`complete=1`) and fallback (`complete=0`, zero 503).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BATCH } from "../src/store/turn-workload-ended.ts";
import { buildTurnWorkloadEnded } from "../src/store/legacy-said-builder.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { turnWorkloadEndedReady, turnWorkloadEndedStep } from "./reference/backfill/turn-workload-ended.ts";
import { usageWorkload } from "./reference/usage-workload.ts";

const Q0 = 1_795_860_000_000;
const Q_MS = 900_000;

const put = (
  db: DatabaseSync,
  id: string | null,
  over: {
    session?: string;
    kind?: string;
    started?: number;
    ended?: number | null;
    outcome?: string | null;
    detail?: string | null;
    verb?: string;
  } = {},
) =>
  db
    .prepare(
      `${over.verb ?? "INSERT"} INTO turns
         (id, session_key, kind, started_at, ended_at, outcome, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      over.session ?? "s1",
      over.kind ?? "turn",
      over.started ?? 1000,
      over.ended === undefined ? null : over.ended,
      over.outcome ?? null,
      over.detail ?? "wide detail payload",
    );

const fill = (db: DatabaseSync, n: number) => {
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const isTitle = i % 9 === 0;
    const isZero = i % 11 === 0;
    const started = 1000 + i * 10;
    const ended = i % 2 === 0 ? (isZero ? started : started + 500) : null;
    put(db, `t${String(i).padStart(4, "0")}`, {
      session: `s${i % 5}`,
      kind: isTitle ? "title" : "turn",
      started,
      ended,
    });
  }
  db.exec("COMMIT");
};

const dropLookup = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER turn_workload_add;
    DROP TRIGGER turn_workload_change;
    DROP TRIGGER turn_workload_drop;
    DROP TRIGGER turn_workload_id_add;
    DROP TRIGGER turn_workload_id_drop;
    DROP TRIGGER turn_workload_id_change;
    DROP TABLE turn_workload_ended;
    DROP TABLE turn_workload_by_id;
    DROP TABLE turn_workload_meta;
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
  ...db.prepare("SELECT complete, cursor, end_id FROM turn_workload_meta WHERE id = 1").get(),
});

const coveringRows = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT ended_at, id, session_key, started_at
       FROM turn_workload_ended ORDER BY ended_at, id`,
    )
    .all()
    .map((r) => ({ ...r }));

const byIdRows = (db: DatabaseSync) =>
  db.prepare("SELECT ended_at, id FROM turn_workload_by_id ORDER BY ended_at, id").all().map((r) => ({ ...r }));

const expectedCovering = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT ended_at, id, session_key, started_at
       FROM turns
       WHERE id IS NOT NULL AND ended_at IS NOT NULL AND started_at IS NOT NULL
         AND COALESCE(kind, '') != 'title' AND ended_at > started_at
       ORDER BY ended_at, id`,
    )
    .all()
    .map((r) => ({ ...r }));

const expectedById = (db: DatabaseSync) =>
  expectedCovering(db).map((r: any) => ({ ended_at: r.ended_at, id: r.id }));

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "turn-workload-ended-"));
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a store of at most BATCH turns populates turn_workload_ended immediately at open", withDir((dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, BATCH);
  const store = Store.open(path);
  try {
    assert.deepEqual(meta(store.db), { complete: 1, cursor: null, end_id: null });
    assert.deepEqual(coveringRows(store.db), expectedCovering(store.db));
    assert.deepEqual(byIdRows(store.db), expectedById(store.db));
  } finally {
    store.close();
  }
}));

test("a larger old store opens with turn_workload_ended empty and backfills in bounded 64-row steps", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, 200);
  const store = Store.open(path);
  let builder: ReturnType<typeof buildTurnWorkloadEnded> | null = null;
  try {
    const end = (store.db.prepare("SELECT MAX(rowid) AS m FROM turns").get() as { m: number }).m;
    assert.deepEqual(meta(store.db), { complete: 0, cursor: null, end_id: end });
    assert.deepEqual(coveringRows(store.db), [], "opening copies 0 rows on >64-turn stores");
    assert.equal(turnWorkloadEndedReady(store.db), false);

    assert.deepEqual(turnWorkloadEndedStep(store.db), { done: false, visited: BATCH });
    // Concurrent writes while backfilling: triggers keep both tables consistent.
    put(store.db, "new1", { session: "s0", started: 8000, ended: 9000 });
    store.db.prepare("UPDATE turns SET ended_at = 7000 WHERE id = 't0001'").run();
    store.db.prepare("UPDATE turns SET ended_at = 7100, kind = 'turn' WHERE id = 't0151'").run();
    store.db.prepare("DELETE FROM turns WHERE id = 't0002' OR id = 't0160'").run();

    const previous = Promise.withResolvers<void>();
    builder = buildTurnWorkloadEnded(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(turnWorkloadEndedReady(store.db), true);
    assert.deepEqual(coveringRows(store.db), expectedCovering(store.db));
    assert.deepEqual(byIdRows(store.db), expectedById(store.db));

    // Verify EXPLAIN QUERY PLAN uses only turn_workload_ended PK seek and never touches `turns`.
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT s.rowid, w.started_at, w.ended_at
         FROM turn_workload_ended w
         JOIN sessions s ON s.key = w.session_key
         WHERE w.ended_at > ? AND w.started_at < ? AND (s.ws = ? OR s.ws IS NULL)`,
      )
      .all(1500, 10000, "ws1") as { detail: string }[];
    const details = plan.map((p) => p.detail).join(" | ");
    assert.equal(/\bturns\b/.test(details), false, `covering query must not touch turns table: ${details}`);
    assert.equal(details.includes("SEARCH w USING PRIMARY KEY"), true, `expected PK range seek on turn_workload_ended: ${details}`);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("every way a turn is written keeps turn_workload_ended in exact sync with turns", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  const same = (what: string) => {
    assert.deepEqual(coveringRows(db), expectedCovering(db), `${what} (covering)`);
    assert.deepEqual(byIdRows(db), expectedById(db), `${what} (by_id)`);
  };
  try {
    put(db, "a", { session: "s1", started: 1000, ended: null });
    put(db, "b", { session: "s1", started: 1000, ended: 2500 });
    put(db, "t-title", { session: "s1", kind: "title", started: 1000, ended: 2600 });
    put(db, "t-zero", { session: "s1", started: 2000, ended: 2000 });
    put(db, "t-neg", { session: "s1", started: 3000, ended: 2500 });
    same("initial inserts incl. running, title, zero/negative duration");

    db.prepare("UPDATE turns SET ended_at = 3000 WHERE id = 'a'").run();
    same("running -> ended");
    db.prepare("UPDATE turns SET ended_at = 3500, started_at = 1200 WHERE id = 'a'").run();
    same("ended_at and started_at updated");
    db.prepare("UPDATE turns SET session_key = 's2' WHERE id = 'a'").run();
    same("session_key updated with same ended_at");
    db.prepare("UPDATE turns SET kind = 'title' WHERE id = 'a'").run();
    same("kind -> title removes from turn_workload_ended");
    db.prepare("UPDATE turns SET kind = 'turn' WHERE id = 'a'").run();
    same("kind -> turn restores to turn_workload_ended");
    db.prepare("UPDATE turns SET ended_at = 1200 WHERE id = 'a'").run();
    same("ended_at <= started_at removes from turn_workload_ended");
    db.prepare("UPDATE turns SET ended_at = 3600 WHERE id = 'a'").run();
    db.prepare("UPDATE turns SET ended_at = NULL WHERE id = 'a'").run();
    same("reopened ended_at -> NULL");
    db.prepare("UPDATE turns SET ended_at = 3700 WHERE id = 'a'").run();
    db.prepare("UPDATE turns SET id = 'a2' WHERE id = 'a'").run();
    same("id renamed");
    db.prepare("UPDATE turns SET detail = 'unrelated wide column update' WHERE id = 'a2'").run();
    same("unrelated column update");
    db.prepare("DELETE FROM turns WHERE id = 'b'").run();
    same("deleted");

    // INSERT OR REPLACE: ended -> running removes old row under recursive_triggers=OFF
    put(db, "e", { session: "s1", started: 1000, ended: 4000 });
    same("before INSERT OR REPLACE");
    put(db, "e", { session: "s1", started: 1000, ended: null, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE ended -> running removes old row");
    assert.equal(coveringRows(db).some((r: any) => r.id === "e"), false);

    // INSERT OR REPLACE: ended -> ended with new session_key & ended_at
    put(db, "e", { session: "s1", started: 1000, ended: 4100, verb: "INSERT OR REPLACE" });
    put(db, "e", { session: "s3", started: 1500, ended: 4200, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE ended -> ended updates covering row cleanly");

    // UPDATE OR REPLACE replacing an existing ended turn with a title turn
    put(db, "f", { session: "s1", kind: "title", started: 1000, ended: 4300 });
    db.prepare("UPDATE OR REPLACE turns SET id = 'e' WHERE id = 'f'").run();
    same("UPDATE OR REPLACE by id with title turn removes replaced id");

    // NULL id handling
    put(db, null, { session: "s1", started: 1000, ended: 5000 });
    same("NULL id ignored cleanly");
    db.prepare("UPDATE turns SET id = 'k' WHERE id IS NULL").run();
    same("NULL id assigned");
    db.prepare("UPDATE turns SET id = NULL WHERE id = 'k'").run();
    same("id cleared back to NULL");
  } finally {
    store.close();
  }
});

const nativeReaderBinary = pionBinary();

test(
  "stillfail-pion usageWorkload turn_workload_ended fast path matches fallback and reference byte-for-byte",
  { skip: nativeReaderBinary === null ? "stillfail-pion binary not built" : false },
  withDir(async (dir) => {
    const path = join(dir, "stillfail.db");
    const store = Store.open(path);
    const readers = readersOf(dir, nativeReaderBinary!);
    try {
      const db = store.db;
      db.prepare(
        `INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws)
         VALUES('s-home','chat','thread','T','u','claude','cc','/w','st-1',1,1,'ws-a'),
               ('s-null','chat','thread','T','u','claude','cc','/w','st-2',1,1,NULL),
               ('s-other','chat','thread','T','u','claude','cc','/w','st-3',1,1,'ws-b')`,
      ).run();

      put(db, "t-home-1", { session: "s-home", started: Q0, ended: Q0 + 300_000 });
      put(db, "t-home-2", { session: "s-home", started: Q0 + 150_000, ended: Q0 + 600_000 });
      put(db, "t-home-title", { session: "s-home", kind: "title", started: Q0, ended: Q0 + 900_000 });
      put(db, "t-home-zero", { session: "s-home", started: Q0 + 100_000, ended: Q0 + 100_000 });
      put(db, "t-null-1", { session: "s-null", started: Q0 + 60_000, ended: Q0 + 480_000 });
      put(db, "t-other-1", { session: "s-other", started: Q0, ended: Q0 + 900_000 });
      put(db, "t-straddle", { session: "s-home", started: Q0 - 120_000, ended: Q0 + 120_000 });
      // (a turn with no id, as `turns.id` allows: neither path counts it, as the covering table never holds one)
      put(db, null, { session: "s-home", started: Q0 + 30_000, ended: Q0 + 840_000 });
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM turns WHERE id IS NULL").get() as { n: number }).n, 1);

      const viewers: Array<Record<string, unknown> | null> = [
        { workspace: "ws-a", home: true },
        { workspace: "ws-a", home: false },
        { workspace: "ws-b", home: false },
        { workspace: "bad/ws", home: true },
        { workspace: null, home: false },
        null,
      ];
      for (const viewer of viewers) {
        const req = {
          from: String(Q0),
          to: String(Q0 + Q_MS),
          stepMs: String(Q_MS),
          asOf: String(Q0 + Q_MS),
          viewer,
        };
        const fastPion = JSON.parse(await readers.read("usageWorkload", req, "en"));
        const fastRef = usageWorkload(store as any, req);
        assert.deepStrictEqual(fastPion, fastRef, `fast path pion vs ref for viewer=${JSON.stringify(viewer)}`);

        // Flip turn_workload_meta.complete = 0 -> must seamlessly fall back to turns INDEXED BY turns_ended with ZERO 503!
        db.prepare("UPDATE turn_workload_meta SET complete = 0 WHERE id = 1").run();
        try {
          const fbPion = JSON.parse(await readers.read("usageWorkload", req, "en"));
          const fbRef = usageWorkload(store as any, req);
          assert.deepStrictEqual(fbPion, fastPion, `fallback pion vs fast pion for viewer=${JSON.stringify(viewer)}`);
          assert.deepStrictEqual(fbRef, fastRef, `fallback ref vs fast ref for viewer=${JSON.stringify(viewer)}`);
        } finally {
          db.prepare("UPDATE turn_workload_meta SET complete = 1 WHERE id = 1").run();
        }
      }
    } finally {
      readers.close();
      store.close();
    }
  }),
);
