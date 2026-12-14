// job_workload_ended / job_workload_by_id (station/src/store/job-workload-ended.ts):
// verifies 0-row startup on stores > 64 jobs, bounded 64-row backfill via `buildJobWorkloadEnded`,
// O(log N) trigger maintenance across every SQLite write form (INSERT, UPDATE of covered columns,
// DELETE, REPLACE by token/id, NULL id, watch/port toggles, malformed remote keys),
// EXPLAIN QUERY PLAN proof of zero `jobs` lookups on the covering path, and `stillfail-pion` parity
// across both fast-path (`complete=1`) and fallback (`complete=0`, zero 503).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BATCH } from "../src/store/job-workload-ended.ts";
import { buildJobWorkloadEnded } from "../src/store/legacy-said-builder.ts";
import { remoteWs } from "../src/store/rows.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { jobWorkloadEndedReady, jobWorkloadEndedStep } from "./reference/backfill/job-workload-ended.ts";
import { usageWorkload } from "./reference/usage-workload.ts";

const Q0 = 1_795_860_000_000;
const Q_MS = 900_000;

const put = (
  db: DatabaseSync,
  id: string | null,
  over: {
    state?: string;
    started?: number;
    ended?: number | null;
    ran?: number | null;
    restarts?: number;
    exitCode?: number | null;
    watch?: number;
    port?: number | null;
    token?: string;
    session?: string;
    verb?: string;
  } = {},
) =>
  db
    .prepare(
      `${over.verb ?? "INSERT"} INTO jobs
         (id, session_key, name, command, cwd, port, token, state, exit_code, started_at, ended_at, restarts, log, watch, ran_at)
       VALUES (?, ?, 'n', 'a long command', '/tmp', ?, ?, ?, ?, ?, ?, ?, '/tmp/l', ?, ?)`,
    )
    .run(
      id,
      over.session ?? "s1",
      over.port ?? null,
      over.token ?? `t-${id}`,
      over.state ?? "running",
      over.exitCode ?? null,
      over.started ?? 1000,
      over.ended ?? null,
      over.restarts ?? 0,
      over.watch ?? 0,
      over.ran ?? null,
    );

const fill = (db: DatabaseSync, n: number) => {
  db.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const isRemote = i % 3 === 0;
    const isWatch = i % 11 === 0;
    const hasPort = i % 13 === 0;
    const ended = i % 2 === 0 ? 2000 + i : null;
    put(db, `j${String(i).padStart(4, "0")}`, {
      session: isRemote ? `remote:ws1:peer1:s${i}` : `s${i % 5}`,
      state: ended !== null ? "exited" : "running",
      started: 1000 + i,
      ended,
      ran: ended !== null && i % 4 === 0 ? 1500 + i : null,
      restarts: i % 7 === 0 ? 1 : 0,
      exitCode: ended !== null ? 0 : null,
      watch: isWatch ? 1 : 0,
      port: hasPort ? 3000 + i : null,
    });
  }
  db.exec("COMMIT");
};

const dropLookup = (db: DatabaseSync) =>
  db.exec(`
    DROP TRIGGER job_workload_before_add;
    DROP TRIGGER job_workload_add;
    DROP TRIGGER job_workload_before_change;
    DROP TRIGGER job_workload_change;
    DROP TRIGGER job_workload_drop;
    DROP TRIGGER job_workload_id_add;
    DROP TRIGGER job_workload_id_drop;
    DROP TRIGGER job_workload_id_change;
    DROP TABLE job_workload_ended;
    DROP TABLE job_workload_by_id;
    DROP TABLE job_workload_replaced;
    DROP TABLE job_workload_meta;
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
  ...db.prepare("SELECT complete, cursor, end_id FROM job_workload_meta WHERE id = 1").get(),
});

const coveringRows = (db: DatabaseSync) =>
  db
    .prepare(
      `SELECT ended_at, id, is_remote, scope, rr_session, started_at, ran_at, restarts, exited_or_code
       FROM job_workload_ended ORDER BY ended_at, id`,
    )
    .all()
    .map((r) => ({ ...r }));

const byIdRows = (db: DatabaseSync) =>
  db.prepare("SELECT ended_at, id FROM job_workload_by_id ORDER BY ended_at, id").all().map((r) => ({ ...r }));

const expectedCovering = (db: DatabaseSync) => {
  const raw = db
    .prepare(
      `SELECT ended_at, id, session_key, started_at, ran_at, COALESCE(restarts, 0) AS restarts, state, exit_code
       FROM jobs
       WHERE id IS NOT NULL AND ended_at IS NOT NULL AND COALESCE(watch, 0) = 0 AND port IS NULL
       ORDER BY ended_at, id`,
    )
    .all() as {
    ended_at: number;
    id: string;
    session_key: string;
    started_at: number;
    ran_at: number | null;
    restarts: number;
    state: string;
    exit_code: number | null;
  }[];
  return raw.map((r) => {
    const isRemote = r.session_key.startsWith("remote:") ? 1 : 0;
    const scope = isRemote ? (remoteWs(r.session_key) ?? "") : r.session_key;
    const rrSession = isRemote === 1 && r.ran_at === null && r.restarts === 0 ? r.session_key : null;
    const exitedOrCode = r.state === "exited" || r.exit_code !== null ? 1 : 0;
    return {
      ended_at: r.ended_at,
      id: r.id,
      is_remote: isRemote,
      scope,
      rr_session: rrSession,
      started_at: r.started_at,
      ran_at: r.ran_at,
      restarts: r.restarts,
      exited_or_code: exitedOrCode,
    };
  });
};

const expectedById = (db: DatabaseSync) =>
  expectedCovering(db).map((r) => ({ ended_at: r.ended_at, id: r.id }));

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "job-workload-ended-"));
    try {
      await f(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("a store of at most BATCH jobs populates job_workload_ended immediately at open", withDir((dir) => {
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

test("a larger old store opens with job_workload_ended empty and backfills in bounded 64-row steps", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  oldStore(path, 200);
  const store = Store.open(path);
  let builder: ReturnType<typeof buildJobWorkloadEnded> | null = null;
  try {
    const end = (store.db.prepare("SELECT MAX(rowid) AS m FROM jobs").get() as { m: number }).m;
    assert.deepEqual(meta(store.db), { complete: 0, cursor: null, end_id: end });
    assert.deepEqual(coveringRows(store.db), [], "opening copies 0 rows on >64-job stores");
    assert.equal(jobWorkloadEndedReady(store.db), false);

    assert.deepEqual(jobWorkloadEndedStep(store.db), { done: false, visited: BATCH });
    // Concurrent writes while backfilling: triggers keep both tables consistent.
    put(store.db, "new1", { state: "exited", ended: 9000, ran: 8500, session: "remote:ws1:p1:c1" });
    store.db.prepare("UPDATE jobs SET state = 'exited', ended_at = 7000, ran_at = 6500 WHERE id = 'j0001'").run();
    store.db.prepare("UPDATE jobs SET state = 'failed', ended_at = 7100, watch = 0, port = NULL WHERE id = 'j0151'").run();
    store.db.prepare("DELETE FROM jobs WHERE id = 'j0002' OR id = 'j0160'").run();

    const previous = Promise.withResolvers<void>();
    builder = buildJobWorkloadEnded(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(jobWorkloadEndedReady(store.db), true);
    assert.deepEqual(coveringRows(store.db), expectedCovering(store.db));
    assert.deepEqual(byIdRows(store.db), expectedById(store.db));

    // Verify EXPLAIN QUERY PLAN uses only job_workload_ended PK seek and never touches `jobs`.
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT w.is_remote, w.exited_or_code, w.started_at, w.ended_at, w.restarts, w.ran_at, (rr.job IS NOT NULL), rr.at
         FROM job_workload_ended w
         LEFT JOIN sessions s ON s.key = CASE WHEN w.is_remote = 0 THEN w.scope END
         LEFT JOIN remote_runs rr ON rr.job = CASE WHEN w.ran_at IS NULL AND w.restarts = 0 AND w.is_remote = 1 THEN w.id END AND rr.session = w.rr_session
         WHERE w.ended_at > ? AND w.started_at < ?
           AND (CASE WHEN w.is_remote = 1 THEN w.scope = ? ELSE (s.key IS NULL OR s.ws = ? OR s.ws IS NULL) END)`,
      )
      .all(1500, 10000, "ws1", "ws1") as { detail: string }[];
    const details = plan.map((p) => p.detail).join(" | ");
    assert.equal(details.includes("jobs"), false, `covering query must not touch jobs table: ${details}`);
    assert.equal(details.includes("SEARCH w USING PRIMARY KEY"), true, `expected PK range seek on job_workload_ended: ${details}`);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("every way a job is written keeps job_workload_ended in exact sync with jobs", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  const same = (what: string) => {
    assert.deepEqual(coveringRows(db), expectedCovering(db), `${what} (covering)`);
    assert.deepEqual(byIdRows(db), expectedById(db), `${what} (by_id)`);
  };
  try {
    put(db, "a");
    put(db, "b", { state: "exited", ended: 2500, ran: 2100 });
    put(db, "c", { session: "remote:ws-a:peer1:chat:1", state: "stopped", ended: 2600 });
    put(db, "c-bad-slash", { session: "remote:ws/bad:peer1:s1", state: "exited", ended: 2610 });
    put(db, "c-bad-st", { session: "remote:ws-a:peer/1:s1", state: "exited", ended: 2620 });
    put(db, "c-bad-tail", { session: "remote:ws-a:peer1:", state: "exited", ended: 2630 });
    put(db, "c-bad-empty", { session: "remote::peer1:s1", state: "exited", ended: 2640 });
    put(db, "w-watch", { state: "exited", ended: 2700, watch: 1 });
    put(db, "w-port", { state: "exited", ended: 2800, port: 8080 });
    same("initial inserts incl. malformed remote keys and watch/port");

    db.prepare("UPDATE jobs SET state = 'exited', ended_at = 3000, ran_at = 2900 WHERE id = 'a'").run();
    same("running -> ended");
    db.prepare("UPDATE jobs SET ended_at = 3500, started_at = 1100, ran_at = NULL, restarts = 1, exit_code = 137, state = 'stopped' WHERE id = 'a'").run();
    same("covered columns updated");
    db.prepare("UPDATE jobs SET session_key = 'remote:ws-b:p2:s2', restarts = 0 WHERE id = 'a'").run();
    same("session_key + restarts updated (populates rr_session)");
    db.prepare("UPDATE jobs SET watch = 1 WHERE id = 'a'").run();
    same("watch=1 removes from job_workload_ended");
    db.prepare("UPDATE jobs SET watch = 0, port = 9000 WHERE id = 'a'").run();
    same("port!=NULL keeps excluded");
    db.prepare("UPDATE jobs SET port = NULL WHERE id = 'a'").run();
    same("port=NULL restores to job_workload_ended");
    db.prepare("UPDATE jobs SET ended_at = NULL, state = 'running' WHERE id = 'a'").run();
    same("reopened ended_at -> NULL");
    db.prepare("UPDATE jobs SET state = 'exited', ended_at = 3600 WHERE id = 'a'").run();
    db.prepare("UPDATE jobs SET id = 'a2' WHERE id = 'a'").run();
    same("id renamed");
    db.prepare("DELETE FROM jobs WHERE id = 'b'").run();
    same("deleted");

    put(db, "e", { state: "exited", ended: 4000 });
    put(db, "g", { token: "t-e", state: "running", ended: null, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE by token with running job removes old ended id");
    assert.equal(coveringRows(db).some((r) => r.id === "e"), false);

    put(db, "g", { token: "t-g2", state: "exited", ended: 4200, verb: "INSERT OR REPLACE" });
    same("INSERT OR REPLACE by id");

    put(db, "h", { state: "exited", ended: 4300, watch: 1 });
    db.prepare("UPDATE OR REPLACE jobs SET token = 't-g2' WHERE id = 'h'").run();
    same("UPDATE OR REPLACE by token with watch job removes replaced id");

    put(db, null, { token: "t-null", state: "exited", ended: 5000 });
    same("NULL id ignored cleanly");
    db.prepare("UPDATE jobs SET id = 'k' WHERE id IS NULL").run();
    same("NULL id assigned");
    db.prepare("UPDATE jobs SET id = NULL WHERE id = 'k'").run();
    same("id cleared back to NULL");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM job_workload_replaced").get() as { n: number }).n, 0);
  } finally {
    store.close();
  }
});

const nativeReaderBinary = pionBinary();

test(
  "stillfail-pion usageWorkload covering fast path matches fallback and reference byte-for-byte",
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

      // Ended compute jobs covering every branch: ran_at, legacy exited, legacy exit_code, orphan, remote ran_at,
      // remote legacy with matching & mismatched remote_runs, restarted, malformed remote keys, watch/port exclusions.
      put(db, "j-ran", { session: "s-home", state: "stopped", started: Q0, ended: Q0 + 600_000, ran: Q0 + 150_000 });
      put(db, "j-leg-exit", { session: "s-null", state: "exited", started: Q0 + 60_000, ended: Q0 + 360_000 });
      put(db, "j-leg-code", { session: "orphan:k", state: "stopped", exitCode: 137, started: Q0 + 120_000, ended: Q0 + 420_000 });
      put(db, "j-restarted", { session: "s-home", state: "exited", started: Q0, ended: Q0 + 600_000, restarts: 1 });
      put(db, "r-ran", { session: "remote:ws-a:peer1:chat:1", state: "exited", started: Q0, ended: Q0 + 450_000, ran: Q0 + 150_000 });
      put(db, "r-rr-ok", { session: "remote:ws-a:peer1:chat:2", state: "stopped", started: Q0, ended: Q0 + 900_000 });
      store.noteRemoteRun("r-rr-ok", "remote:ws-a:peer1:chat:2", Q0 + 300_000);
      put(db, "r-rr-mismatch", { session: "remote:ws-a:peer1:chat:3", state: "stopped", started: Q0, ended: Q0 + 900_000 });
      store.noteRemoteRun("r-rr-mismatch", "remote:ws-a:peer1:chat:OTHER", Q0 + 300_000);
      put(db, "r-other", { session: "remote:ws-b:peer1:chat:4", state: "exited", started: Q0, ended: Q0 + 900_000, ran: Q0 });
      put(db, "r-bad-slash", { session: "remote:ws-a:peer/1:chat:5", state: "exited", started: Q0, ended: Q0 + 900_000, ran: Q0 });
      put(db, "j-watch-end", { session: "s-home", state: "exited", started: Q0, ended: Q0 + 900_000, ran: Q0, watch: 1 });
      put(db, "j-port-end", { session: "s-home", state: "exited", started: Q0, ended: Q0 + 900_000, ran: Q0, port: 8080 });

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

        // Flip job_workload_meta.complete = 0 -> must seamlessly fall back to job_ended_by_time with ZERO 503 and identical output!
        db.prepare("UPDATE job_workload_meta SET complete = 0 WHERE id = 1").run();
        try {
          const fbPion = JSON.parse(await readers.read("usageWorkload", req, "en"));
          const fbRef = usageWorkload(store as any, req);
          assert.deepStrictEqual(fbPion, fastPion, `fallback pion vs fast pion for viewer=${JSON.stringify(viewer)}`);
          assert.deepStrictEqual(fbRef, fastRef, `fallback ref vs fast ref for viewer=${JSON.stringify(viewer)}`);
        } finally {
          db.prepare("UPDATE job_workload_meta SET complete = 1 WHERE id = 1").run();
        }
      }
    } finally {
      readers.close();
      store.close();
    }
  }),
);
