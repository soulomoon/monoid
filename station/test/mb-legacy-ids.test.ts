// The reader's session backfill copies an older store's id-keyed lookups as the TypeScript does: the archive policy
// (`archivePolicyIndexStep`), the decisions by time (`decisionTimeIndexStep`) and by session
// (`decisionSessionIndexStep`), and the session lookup's repair (`decisionSessionRepairStep`), including emptying an
// old repair table and making its index and triggers again, and the jobs' ends by rowid (`jobEndsStep`): the same
// answers and tables, batch by batch.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import { archivePolicyIndexStep, installArchivePolicyIndex } from "./reference/backfill/archive-policy-index.ts";
import { decisionSessionIndexStep, decisionSessionRepairStep, installDecisionSessionIndex } from "./reference/backfill/legacy-decision-session.ts";
import { decisionTimeIndexStep, installDecisionTimeIndex } from "./reference/backfill/legacy-decision-time.ts";
import { installJobEnds, jobEndsStep } from "./reference/backfill/job-ends.ts";
import { Store } from "../src/store/store.ts";

const binary = pionBinary();

type Setup = "plain" | "repair" | "emptying";

/// A store of 300 policies and 300 decisions from before their lookups, the lookups made over them (`repair`: the
/// session lookup's index removed, so a repair is made beside it; `emptying`: the repair's index removed too, its
/// table to be emptied first).
function old(setup: Setup) {
  const dir = mkdtempSync(join(tmpdir(), "mb-legacy-ids-"));
  const path = join(dir, "stillfail.db");
  const store = Store.open(path, join(dir, "archive")), db = store.db;
  db.exec("DROP INDEX IF EXISTS archive_policy_by_ws; DROP INDEX IF EXISTS decision_checks_lately; DROP INDEX IF EXISTS decision_checks_session");
  db.exec("BEGIN");
  for (let i = 1; i <= 300; i++) {
    db.prepare("INSERT INTO archive_policy(id,at,policy,author,summary,ws) VALUES (?,?,?,?,?,?)").run(i, i, "p", "a", "s", i % 4 === 0 ? null : `w${i % 3}`);
    db.prepare("INSERT INTO decision_checks(id,session,created_at,result) VALUES (?,?,?,?)").run(i, `s${i % 9}`, i * 3, "r");
  }
  db.exec("COMMIT");
  installArchivePolicyIndex(db);
  installDecisionTimeIndex(db);
  installDecisionSessionIndex(db);
  if (setup !== "plain") {
    db.exec("DROP INDEX legacy_decision_session_by_session");
    installDecisionSessionIndex(db);
  }
  if (setup === "emptying") {
    db.prepare("INSERT INTO decision_checks(id,session,created_at,result) VALUES (500,'s1',1500,'r')").run();
    db.exec("INSERT INTO legacy_decision_session_repair(id,session) SELECT id, session FROM decision_checks WHERE id <= 150");
    db.exec("DROP INDEX legacy_decision_session_repair_by_session");
    installDecisionSessionIndex(db);
  }
  return { dir, path, store, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function writes(f: ReturnType<typeof old>, n: number) {
  const db = f.store.db;
  if (n === 1) {
    db.exec("INSERT INTO archive_policy(id,at,policy,author,summary,ws) VALUES (400,1,'p','a','s','late')");
    db.exec("UPDATE archive_policy SET ws = 'moved' WHERE id = 7");
    db.exec("DELETE FROM archive_policy WHERE id = 290");
    db.exec("INSERT INTO decision_checks(id,session,created_at,result) VALUES (400,'late',1,'r')");
    db.exec("UPDATE decision_checks SET session = 'moved' WHERE id IN (5, 295)");
    db.exec("DELETE FROM decision_checks WHERE id = 296");
  }
}

const bare = (sql: string | null) => (sql ?? "").replace(/\s+/g, "");
function tables(store: Store): string {
  const db = store.db;
  const schema = (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'legacy_decision%' OR name LIKE 'archive_policy_lookup%' ORDER BY type, name").all() as { sql: string | null }[])
    .map((r) => ({ ...r, sql: bare(r.sql) }));
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'legacy_decision%' OR name LIKE 'archive_policy_lookup%') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  return JSON.stringify([schema, names.map((name) => (db.prepare(`SELECT * FROM ${name}`).all() as object[]).map((r) => JSON.stringify(r)).sort())]);
}

const kinds = [
  ["legacy-policy", archivePolicyIndexStep, "plain"],
  ["legacy-decision-time", decisionTimeIndexStep, "plain"],
  ["legacy-decision-session", decisionSessionIndexStep, "plain"],
  ["legacy-decision-session-repair", decisionSessionRepairStep, "repair"],
  ["legacy-decision-session-repair", decisionSessionRepairStep, "emptying"],
] as const;

for (const [kind, step, setup] of kinds) {
  test(`the reader's session backfill prepares ${kind}${setup === "emptying" ? " after emptying its old table" : ""} as the TypeScript does`, async () => {
    assert.notEqual(binary, null, "the reader is built (pion/station/scripts/build.sh, or STILLFAIL_PION_READER)");
    const ts = old(setup), mb = old(setup);
    const builder = new MbProcess(binary!, ["--builder", "session-backfill", "--db", mb.path]);
    try {
      assert.equal(tables(mb.store), tables(ts.store));
      let n = 0, done = false;
      for (; n < 30 && !done; n++) {
        writes(ts, n); writes(mb, n);
        const answered = new Promise<{ done: boolean; error?: string; fallback?: boolean }>((resolve) => builder.once("message", resolve));
        builder.postMessage({ kind });
        const ours = await answered;
        assert.equal(ours.error, undefined);
        assert.equal(ours.fallback, undefined);
        done = step(ts.store.db).done;
        assert.equal(ours.done, done, `batch ${n}`);
        assert.equal(tables(mb.store), tables(ts.store), `batch ${n}`);
      }
      assert.ok(done && n >= (setup === "emptying" ? 7 : 5), `${n} batches`);
    } finally {
      await builder.terminate();
      ts.close(); mb.close();
    }
  });
}

/// A store of 200 jobs from before job_ends (some without an end, one without an id), the lookup made over them.
function oldJobs() {
  const dir = mkdtempSync(join(tmpdir(), "mb-job-ends-"));
  const path = join(dir, "stillfail.db");
  const store = Store.open(path, join(dir, "archive")), db = store.db;
  const put = db.prepare(`INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, ended_at, log)
    VALUES (?, 's', 'n', 'c', '/tmp', ?, ?, 1, ?, 'l')`);
  db.exec("BEGIN");
  for (let i = 1; i <= 200; i++) put.run(i === 77 ? null : `j${i}`, `t${i}`, i % 3 === 0 ? "running" : "exited", i % 3 === 0 ? null : i * 10);
  db.exec("COMMIT");
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'job_ends_%'").all() as { name: string }[])
    db.exec(`DROP TRIGGER "${r.name}"`);
  db.exec("DROP TABLE job_ends_meta; DROP TABLE job_ends; DROP TABLE job_ends_replaced");
  installJobEnds(db);
  return { path, store, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function jobWrites(db: Store["db"], n: number) {
  if (n === 1) {
    db.exec("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES ('late', 's', 'n', 'c', '/tmp', 'tl', 'running', 1, 'l')");
    db.exec("UPDATE jobs SET state = 'failed', ended_at = 5 WHERE id IN ('j3', 'j150')");
    db.exec("DELETE FROM jobs WHERE id IN ('j2', 'j160')");
  }
}

const jobTables = (store: Store) => JSON.stringify(["job_ends", "job_ends_meta", "job_ends_replaced"].map((name) =>
  (store.db.prepare(`SELECT * FROM ${name}`).all() as object[]).map((r) => JSON.stringify(r)).sort()));

test("the reader's session backfill copies the jobs' ends as the TypeScript does", async () => {
  assert.notEqual(binary, null, "the reader is built (pion/station/scripts/build.sh, or STILLFAIL_PION_READER)");
  const ts = oldJobs(), mb = oldJobs();
  const builder = new MbProcess(binary!, ["--builder", "session-backfill", "--db", mb.path]);
  try {
    assert.equal(jobTables(mb.store), jobTables(ts.store));
    let n = 0, done = false;
    for (; n < 30 && !done; n++) {
      jobWrites(ts.store.db, n); jobWrites(mb.store.db, n);
      const answered = new Promise<{ done: boolean; error?: string; fallback?: boolean }>((resolve) => builder.once("message", resolve));
      builder.postMessage({ kind: "job-ends" });
      const ours = await answered;
      assert.equal(ours.error, undefined);
      assert.equal(ours.fallback, undefined);
      done = jobEndsStep(ts.store.db).done;
      assert.equal(ours.done, done, `batch ${n}`);
      assert.equal(jobTables(mb.store), jobTables(ts.store), `batch ${n}`);
    }
    assert.ok(done && n === 4, `${n} batches`);
    assert.deepEqual(mb.store.db.prepare("SELECT id, state, ended_at FROM job_ends ORDER BY id").all(),
      mb.store.db.prepare("SELECT id, state, ended_at FROM jobs WHERE id IS NOT NULL ORDER BY id").all());
  } finally {
    await builder.terminate();
    ts.close(); mb.close();
  }
});
