// The register of what an account's database keeps up, run by both cores on one real SQLite file (`node:sqlite`):
// `client/core-ts/src/db/maintenance.ts` through `Data`, and `pion/client-core`'s `cc_maint.pion` through `parity_cli`
// (`l5real.maint`), each on a database an older core left (indexes left to make, logs not counted, jobs over past
// what is kept), the budgets answered by this test's host the same for both: every budgeted step or statement counted,
// some of them out of their budget as a seeded schedule says (rolled back), the rest committed.
//
// ① after every budgeted step the database (what the register makes: `sqlite_master`, the counts, the jobs, `meta`)
//    is the same whichever core ran it; ② the tasks end in the same order, as often interrupted; ③ either core stopped
//    after any step and the other opening the database after it ends where neither stopped would; ④ (a burst whose
//    commit fails) is each core's own: `client/core-ts/test/maintenance.test.ts` (`settle_says_rolled_back…`) and
//    `sync`'s `cc_maint_test.pion` (`a burst whose commit failed is held`) on `sqlite_shell`'s `fail_commits`; ⑤ a
//    whole task's four cases (§4.2) decided alike over a grid; A4: once all are done, the database holds what a new one
//    does, its counts what its rows hold.
//
//   PIONC=<pionc> node --test pion/client-core/test/parity-maint.test.mjs   (client/core-ts's packages installed; in CI,
//   pion-ui.yml's pion-client-core-contract, whose sparse checkout carries what it imports)

import assert from "node:assert/strict";
import { ensureMdKeptBytes, LOG_COUNT_CURSOR, logCountCursorTriggers } from "../../../client/core-ts/src/db/schema.ts";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

// `Data` needs `client/core-ts`'s packages (`pnpm install` there): without them this fails, never skips (CI's contract
// job installs them first).
const [data, testing, runtime, nodeSql, maintenance, jobs, running] = await Promise.all([
  import("../../../client/core-ts/src/data.ts"),
  import("../../../client/core-ts/src/testing.ts"),
  import("../../../client/core-ts/src/runtime.ts"),
  import("../../../client/core-ts/src/hosts/node-sql.ts"),
  import("../../../client/core-ts/src/db/maintenance.ts"),
  import("../../../client/core-ts/src/db/jobs.ts"),
  import("../../../client/core-ts/test/run.ts"),
]);
const core = { ...data, ...testing, ...runtime, ...nodeSql, ...maintenance, ...jobs, ...running };
const run = (effect) => core.run(effect);

/// Which budgeted asks run out (`out`), and from which one on none is answered (`kill`: the process gone): the
/// same decisions for both cores, by the ask's number.
class Budgets {
  constructor(outs = [], killAt = null) {
    this.n = 0;
    this.outs = new Set(outs);
    this.killAt = killAt;
  }
  next() {
    const i = this.n++;
    if (this.killAt !== null && i >= this.killAt) return "kill";
    return this.outs.has(i) ? "out" : "go";
  }
}

const OUT = { by: "steps", steps: 1, ms: 0 };

/// The tables the register's tasks here make or keep (each core's own others, `pc_*` of Pion's, are not its).
const KEPT_BY_TASKS = ["entry", "transcript", "letter", "job", "log_bytes", "log_bytes_done", "pc_log_count"];
const schemaOf = (db) =>
  db
    .prepare(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name IN (${KEPT_BY_TASKS.map(() => "?").join(", ")}) AND name NOT LIKE 'sqlite_%' ORDER BY type, name`)
    .all(...KEPT_BY_TASKS)
    .map((r) => JSON.stringify([r.type, r.name, r.sql]));

/// What the register makes of a database, one string: its schema, the logs' counts and where their counting is, the
/// jobs kept, what it keeps of its whole tasks.
function made(db) {
  const rows = (q) => db.prepare(q).all().map((r) => JSON.stringify(Object.values(r)));
  const cursor = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pc_log_count'").all().length > 0 ? rows("SELECT * FROM pc_log_count ORDER BY 1") : [];
  // (a database whose counts' tables could not be made has none)
  const counts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'log_bytes'").all().length > 0;
  return [
    ...schemaOf(db),
    ...(counts ? rows("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id") : []),
    ...(counts ? rows("SELECT tbl, station FROM log_bytes_done ORDER BY tbl, station") : []),
    ...cursor,
    ...rows("SELECT count(*), sum(open) FROM job"),
    ...rows("SELECT key, value FROM meta WHERE key LIKE 'task %' ORDER BY key"),
  ].join("\n");
}
const hash = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/// `client/core-ts`'s executor on `file` (`Data` over a file with this test's budgets): each step's database after it,
/// and the tasks' ends.
async function runTs(file, budgets) {
  const raw = new DatabaseSync(file);
  const steps = [];
  const sql = new core.NodeSql(raw, true);
  const after = () => steps.push(hash(made(raw)));
  sql.step = (_budget, fn) => {
    const d = budgets.next(raw);
    if (d === "kill") return { refused: "killed" };
    if (raw.isTransaction) return { refused: "in_transaction" };
    raw.exec("BEGIN IMMEDIATE");
    let v;
    try {
      v = fn();
    } catch (e) {
      raw.exec("ROLLBACK");
      after();
      throw e;
    }
    raw.exec(d === "out" ? "ROLLBACK" : "COMMIT");
    after();
    return d === "out" ? { preempted: OUT } : { done: v };
  };
  sql.runWithin = (_budget, q, params = []) => {
    const d = budgets.next(raw);
    if (d === "kill") return { refused: "killed" };
    if (raw.isTransaction) return { refused: "in_transaction" };
    if (d === "out") return (after(), { preempted: OUT });
    const n = sql.run(q, params);
    after();
    return { done: n };
  };
  sql.allWithin = (_budget, q, params = []) => ({ done: sql.all(q, params) });
  const host = new core.FakeHost();
  host.openDbHook = () => sql;
  const runner = new core.Runner(host.time.clock);
  const data = new core.Data(host, runner, { owner: () => "s1" });
  const told = [];
  data.maintTold = (e) => told.push({ task: e.task, steps: e.steps, tries: e.tries, outcome: e.outcome });
  const opened = [];
  await run(data.open(["s1"]));
  // (the logs counted too, as `cache.usage` asks: `log.bytes`)
  await run(data.logsCounted());
  await run(data.maintained);
  await run(data.written);
  data.db("s1")?.settle();
  runner.shutdown();
  raw.close();
  return { steps, told, opened };
}

/// `parity_cli`, its `sql.*` asks answered on `file` with this test's budgets.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.buf = "";
    this.waiting = [];
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    const raw = this.raw;
    const after = () => this.steps.push(hash(made(raw)));
    const all = (q, params = []) => {
      const s = raw.prepare(q);
      s.setReturnArrays(true);
      return s.all(...params);
    };
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: raw.isTransaction });
      if (op === "sql.begin") {
        const d = this.budgets.next(raw);
        if (d === "kill") return reply({ err: "refused: killed" });
        if (raw.isTransaction) return reply({ err: "refused: in_transaction" });
        raw.exec("BEGIN IMMEDIATE");
        this.stepOut = d === "out";
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (raw.isTransaction) raw.exec(this.stepOut || !args.commit ? "ROLLBACK" : "COMMIT");
        after();
        const out = this.stepOut;
        this.stepOut = false;
        return reply({ ok: out ? { preempted: OUT } : null });
      }
      if (op === "sql.exec") return reply({ ok: (raw.exec(args.sql), null) });
      if (op === "sql.run") {
        if (args.budget !== undefined) {
          const d = this.budgets.next(raw);
          if (d === "kill") return reply({ err: "refused: killed" });
          if (raw.isTransaction) return reply({ err: "refused: in_transaction" });
          if (d === "out") return (after(), reply({ err: `preempted: ${JSON.stringify(OUT)}` }));
          const n = Number(raw.prepare(args.sql).run(...(args.params ?? [])).changes ?? 0);
          after();
          return reply({ ok: n });
        }
        return reply({ ok: Number(raw.prepare(args.sql).run(...(args.params ?? [])).changes ?? 0) });
      }
      if (op === "sql.all") return reply({ ok: all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      if (op === "sql.end" && raw.isTransaction) raw.exec("ROLLBACK");
      reply({ err: String(e?.message ?? e) });
    }
  }

  async call(op, args) {
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(resp.err);
    return resp.ok;
  }

  /// The register run on `file` (`l5real.maint`): each step's database after it, and the tasks' ends.
  async maint(file, budgets) {
    this.raw = new DatabaseSync(file);
    this.budgets = budgets;
    this.steps = [];
    this.stepOut = false;
    try {
      const ok = await this.call("l5real.maint", { count: true });
      return { steps: this.steps, told: ok.told, opened: ok.opened };
    } finally {
      this.raw.close();
      this.raw = null;
    }
  }

  /// `file` opened as an account's by this core too (`l5real.initPionDb`): what only it makes made before the fixture
  /// is taken (its own tables take the free pages the register would give back).
  async init(file) {
    this.raw = new DatabaseSync(file);
    this.budgets = new Budgets();
    this.steps = [];
    try {
      await this.call("l5real.initPionDb", {});
    } finally {
      this.raw.close();
      this.raw = null;
    }
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let pion;
let dir;
let fixture;
let fresh;

/// A database `client/core-ts` made, then left as an older core leaves one: its log indexes not made over rows, its
/// logs not counted, more jobs over than are kept.
async function made_old(file) {
  await runTs(file, new Budgets());
  await pion.init(file);
  const db = new DatabaseSync(file);
  db.exec("BEGIN");
  for (let t = 1; t <= 6; t++) {
    const s = db.prepare("INSERT INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)");
    for (let n = 1; n <= 300; n++) s.run(t % 2 ? "ws/a" : "ws/b", t, n, JSON.stringify({ n, text: "x".repeat((n * 7) % 90) }));
  }
  const tr = db.prepare("INSERT INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)");
  for (let k = 1; k <= 5; k++) for (let i = 0; i < 400; i++) tr.run("ws/a", `k${k}`, i, JSON.stringify({ i, a: "y".repeat((i * 3) % 50) }));
  const job = db.prepare("INSERT INTO job (station, id, session, open, ord, chat, json) VALUES ('ws/a', ?, 's', 0, 0, NULL, '{}')");
  for (let i = 0; i < core.CLOSED_JOBS_KEPT + 900; i++) job.run(`j${i}`);
  db.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done; DROP INDEX IF EXISTS entry_n; DROP INDEX IF EXISTS transcript_n");
  db.exec("COMMIT");
  db.close();
}

const copy = (name) => {
  const to = path.join(dir, name);
  fs.copyFileSync(fixture, to);
  return to;
};
const final = (file) => {
  const db = new DatabaseSync(file);
  try {
    return made(db);
  } finally {
    db.close();
  }
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "parity-maint-"));
  // (one build shared by the suites a run takes together, `PION_PARITY_BIN`, else its own)
  const bin = process.env.PION_PARITY_BIN || path.join(dir, "parity_cli");
  if (!process.env.PION_PARITY_BIN) execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
  fixture = path.join(dir, "old.db");
  await made_old(fixture);
  fresh = path.join(dir, "new.db");
  await runTs(fresh, new Budgets());
  await pion.init(fresh);
});

after(() => {
  pion?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const OUTS = [1, 2, 5, 9, 10, 11, 17, 30];

test("①② both cores take the same steps, the database the same after each, and end the same tasks in the same order", async () => {
  for (const outs of [[], OUTS]) {
    const ts = await runTs(copy("ts.db"), new Budgets(outs));
    const pi = await pion.maint(copy("pion.db"), new Budgets(outs));
    assert.ok(ts.steps.length > 10, `steps taken: ${ts.steps.length}`);
    assert.deepEqual(pi.told, ts.told, `the tasks' ends (${outs.length} out of their budget)`);
    assert.deepEqual(pi.steps, ts.steps, "the database after each step");
    assert.equal(final(path.join(dir, "pion.db")), final(path.join(dir, "ts.db")));
  }
});

test("③ either core stopped after any step, the other opening the database after it, ends where neither stopped would", async () => {
  const whole = await runTs(copy("whole.db"), new Budgets(OUTS));
  const end = final(path.join(dir, "whole.db"));
  for (const k of [1, 3, Math.floor(whole.steps.length / 2), whole.steps.length - 2]) {
    for (const [first, then] of [["ts", "pion"], ["pion", "ts"]]) {
      const file = copy(`stop-${k}-${first}.db`);
      const by = (who, budgets) => (who === "ts" ? runTs(file, budgets) : pion.maint(file, budgets));
      await by(first, new Budgets(OUTS, k));
      await by(then, new Budgets());
      assert.equal(final(file), end, `stopped after step ${k} of ${first}, then ${then}`);
    }
  }
});

test("A4 once every task is done the database holds what a new one does, and its counts what its rows hold", async () => {
  for (const who of ["ts", "pion"]) {
    const file = copy(`a4-${who}.db`);
    if (who === "ts") await runTs(file, new Budgets(OUTS));
    else await pion.maint(file, new Budgets(OUTS));
    const db = new DatabaseSync(file);
    const fresh_ = new DatabaseSync(fresh);
    // (the counting's cursor table stays, empty, its triggers gone: made again only as a station is counted in parts)
    const noCursor = (rows) => rows.filter((r) => !r.includes('"pc_log_count"'));
    assert.deepEqual(noCursor(schemaOf(db)), noCursor(schemaOf(fresh_)), `${who}: the schema a new database has`);
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM pc_log_count").get().n), 0, `${who}: no station left counted in parts`);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'pc_log_count_%'").all().length, 0);
    const counted = db.prepare("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id").all().map((r) => [r.tbl, r.station, String(r.id), Number(r.bytes)]);
    const summed = [
      ...db.prepare("SELECT 'entry' AS tbl, station, thread AS id, sum(length(json)) AS bytes FROM entry GROUP BY station, thread").all(),
      ...db.prepare("SELECT 'transcript' AS tbl, station, session AS id, sum(length(json)) AS bytes FROM transcript GROUP BY station, session").all(),
    ].map((r) => [r.tbl, r.station, String(r.id), Number(r.bytes)]).sort((a, b) => (a.join() < b.join() ? -1 : 1));
    assert.deepEqual(counted, summed, `${who}: each log counted to its rows`);
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM job WHERE open = 0").get().n), core.CLOSED_JOBS_KEPT, `${who}: the jobs over kept few`);
    db.close();
    fresh_.close();
  }
});

test("⑤ a whole task's four cases (§4.2) are decided alike by both cores", async () => {
  const now = 1_000_000;
  const cases = [];
  for (const task of ["index", "chat.remake", "room.vacuum"]) {
    for (const tries of [0, core.TRIES - 1, core.TRIES]) {
      for (const opens of [1, core.OPENS - 1, core.OPENS]) {
        cases.push({ task, tries, opens, quiet: null, now });
        for (const hidden of [false, true]) {
          for (const firstPending of [false, true]) {
            for (const idle of [0, core.IDLE_HIDDEN_MS - 1, core.IDLE_HIDDEN_MS, core.IDLE_MS - 1, core.IDLE_MS]) {
              cases.push({ task, tries, opens, quiet: { since: now - idle, hidden, firstPending }, now });
            }
          }
        }
      }
    }
  }
  const said = { no: 0, budget: 1, force: 2 };
  const ts = cases.map((c) => said[core.wholeMay(core.specOf(c.task), c.tries, c.opens, c.quiet, c.now)]);
  assert.deepEqual(await pion.call("l5real.maintPolicy", { cases }), ts);
  // (the four of §4.2: in a quiet with a budget; forced at the third open after the first views; forced at the first
  // short quiet after three interruptions; VACUUM never with no budget while a page is shown)
  const at = (task, tries, opens, idle, hidden = false, firstPending = false) => said[core.wholeMay(core.specOf(task), tries, opens, { since: now - idle, hidden, firstPending }, now)];
  assert.equal(at("index", 0, 1, core.IDLE_MS), 1);
  assert.equal(at("index", 0, core.OPENS, 0, false, true), 2);
  assert.equal(at("index", core.TRIES, 1, core.IDLE_HIDDEN_MS), 2);
  assert.equal(at("room.vacuum", core.TRIES, core.OPENS, core.IDLE_MS * 10), 1);
});

// A literal old schema: changing ensureMdKept must not change the fixture.
function oldTrees(name, count, rowid = false) {
  const file = path.join(dir, name);
  fs.copyFileSync(fresh, file);
  const db = new DatabaseSync(file);
  db.exec(`BEGIN;
    DROP TABLE IF EXISTS md_kept;
    CREATE TABLE md_kept (station TEXT NOT NULL, key TEXT NOT NULL, of TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, key))${rowid ? "" : " WITHOUT ROWID"};
    CREATE INDEX md_kept_used ON md_kept (used);
    CREATE INDEX md_kept_of ON md_kept (station, of);`);
  ensureMdKeptBytes(new core.NodeSql(db, true), new Map());
  const put = db.prepare("INSERT INTO md_kept VALUES (?, ?, 't:7', ?, 1, ?)");
  for (let i = count - 1; i >= 0; i--) {
    const json = JSON.stringify([i, "x".repeat(i < 4 ? 60000 : 5)]);
    put.run(i < 130 ? "ws/a" : "ws/b", String(i).padStart(3, "0"), json.length, json);
  }
  db.exec("COMMIT");
  db.close();
  return file;
}

const moveTrees = (who, file, budgets = new Budgets()) => who === "ts" ? runTs(file, budgets) : pion.maint(file, budgets);
const treesOf = (db) => db.prepare("SELECT * FROM md_kept ORDER BY station, key").all();
const countsOf = (db) => db.prepare("SELECT station, id, bytes FROM log_bytes WHERE tbl = 'md_kept' ORDER BY station, id").all();
function checkMoved(db) {
  assert.equal(db.prepare("SELECT wr FROM pragma_table_list WHERE name = 'md_kept'").get().wr, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'md_kept_v2' OR name GLOB 'md_copy_*'").get().n, 0);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get(), undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'log_bytes_md_kept_*'").get().n, 4);
  assert.deepEqual(countsOf(db), db.prepare("SELECT station, of AS id, sum(size) AS bytes FROM md_kept GROUP BY station, of ORDER BY station, of").all());
  for (const [sql, params, index] of [
    ["SELECT station, key, size FROM md_kept WHERE used >= ? ORDER BY used, station, key LIMIT ?", [-9007199254740991, 128], "md_kept_used"],
    ["SELECT of, key, size FROM md_kept WHERE station = ? AND (of, key) > (?, ?) ORDER BY of, key LIMIT ?", ["ws/a", "t:7", "000", 256], "md_kept_of"],
  ]) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map(r => r.detail);
    assert.equal(plan.length, 1, plan.join());
    assert.ok(plan[0].includes("USING COVERING INDEX " + index), plan.join());
  }
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
}

test("md_kept switches empty tables, only reindexes rowid tables, and skips newer accounts", async () => {
  for (const who of ["ts", "pion"]) {
    for (const kind of ["empty", "index", "newer"]) {
      const file = oldTrees(`${kind}-${who}.db`, kind === "empty" ? 0 : 140, kind === "index");
      const before = new DatabaseSync(file);
      if (kind === "newer") before.exec("PRAGMA user_version = 9999");
      const beforeRows = treesOf(before);
      const ids = "SELECT key, rowid FROM md_kept ORDER BY key";
      const rowids = kind === "index" ? before.prepare(ids).all() : null;
      before.close();
      const original = fs.readFileSync(file);
      const { told } = await moveTrees(who, file);
      if (kind === "newer") {
        assert.deepEqual(fs.readFileSync(file), original);
        assert.ok(!told.some(t => t.task.startsWith("md.")));
        continue;
      }
      const db = new DatabaseSync(file);
      checkMoved(db);
      assert.deepEqual(treesOf(db), beforeRows);
      if (rowids) {
        assert.deepEqual(db.prepare(ids).all(), rowids);
        assert.ok(!told.some(t => t.task === "md.copy"));
      } else {
        assert.equal(told.find(t => t.task === "md.copy")?.steps, 1);
      }
      const victims = db.prepare("SELECT station, key, size FROM md_kept WHERE used >= ? ORDER BY used, station, key LIMIT 128").all(-9007199254740991);
      assert.deepEqual(victims.map(r => r.key), beforeRows.slice(0, 128).map(r => r.key));
      db.close();
    }
  }
});

test("md_kept resumes across cores with a bounded cursor and mirrors old writers until the switch", async () => {
  for (const [first, last] of [["ts", "pion"], ["pion", "ts"]]) {
    const file = oldTrees(`trees-${first}.db`, 160);
    const stop = new Budgets();
    stop.next = (db) => db.prepare("SELECT 1 FROM meta WHERE key = 'md_kept_copy' AND json_array_length(value) = 2").get() ? "kill" : "go";
    await moveTrees(first, file, stop);
    const writer = new DatabaseSync(file);
    assert.deepEqual(JSON.parse(writer.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get().value), ["ws/a", "001"]);
    assert.equal(writer.prepare("SELECT count(*) n FROM md_kept_v2").get().n, 2, "two 60 KB trees fit");
    writer.exec(`BEGIN;
      INSERT OR REPLACE INTO md_kept VALUES ('ws/a','000','t:9',3,2,'[9]');
      UPDATE md_kept SET used = 22 WHERE station = 'ws/a' AND key = '001';
      UPDATE md_kept SET key = 'a' WHERE station = 'ws/a' AND key = '001';
      UPDATE md_kept SET key = '-2' WHERE station = 'ws/a' AND key = '002';
      DELETE FROM md_kept WHERE key = '003';
      INSERT INTO md_kept VALUES ('ws/a','-1','t:8',2,7,'[]');
      INSERT INTO md_kept VALUES ('ws/b','-1','t:8',2,7,'[]');
      DELETE FROM md_kept WHERE station = 'ws/b';
      COMMIT;`);
    const keys = JSON.stringify(["a", "099", "-2", "003", "000", "-1", "001"]);
    const page = db => db.prepare("SELECT m.key, m.used, m.json FROM json_each(?) AS k CROSS JOIN md_kept AS m WHERE m.station = ? AND m.key = k.value").all(keys, "ws/a");
    const beforePage = page(writer);
    const expected = treesOf(writer);
    const counts = countsOf(writer);
    assert.deepEqual(writer.prepare("SELECT key FROM md_kept_v2 ORDER BY key").all().map(r => r.key), ["-1", "-2", "000", "a"]);
    writer.close();
    await moveTrees(last, file);
    const after = new DatabaseSync(file);
    checkMoved(after);
    assert.deepEqual(treesOf(after), expected);
    assert.deepEqual(page(after), beforePage);
    assert.deepEqual(countsOf(after), counts);
    after.exec("DELETE FROM md_kept WHERE key = '000'");
    checkMoved(after);
    after.close();
    const again = await moveTrees(first, file);
    assert.ok(!again.told.some(t => t.task === "md.copy" || t.task === "md.swap"));
  }
});

test("md_kept copies 64 small trees at most and still mirrors writes after the end marker", async () => {
  for (const who of ["ts", "pion"]) {
    const file = oldTrees(`end-${who}.db`, 142);
    const db = new DatabaseSync(file);
    db.exec("DELETE FROM md_kept WHERE key < '004'");
    db.close();
    const stop = new Budgets();
    const positions = new Set();
    stop.next = raw => {
      const value = raw.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get()?.value;
      if (value === "[null]") return "kill";
      if (value && value !== "[]") positions.add(JSON.parse(value).join("/"));
      return "go";
    };
    await moveTrees(who, file, stop);
    assert.deepEqual([...positions], ["ws/a/067", "ws/b/131", "ws/b/141"]);
    const writer = new DatabaseSync(file);
    assert.deepEqual(writer.prepare("SELECT * FROM md_kept_v2 ORDER BY station, key").all(), treesOf(writer));
    writer.exec("DELETE FROM md_kept WHERE key = '067'; UPDATE md_kept SET used = 42 WHERE key = '141'");
    const expected = treesOf(writer);
    writer.close();
    await moveTrees(who === "ts" ? "pion" : "ts", file);
    const after = new DatabaseSync(file);
    checkMoved(after);
    assert.deepEqual(treesOf(after), expected);
    after.close();
  }
});

// (the Pion core fails an open whose counts' tables cannot be made, so only the TypeScript core opens such a database)
test("md_kept switches without the logs' counts where openLogBytes could not make them", async () => {
  const file = oldTrees("uncounted-ts.db", 140);
  const db = new DatabaseSync(file);
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%log_bytes%'").all()) db.exec(`DROP TRIGGER ${name}`);
  // (an index of the name keeps CREATE TABLE IF NOT EXISTS log_bytes failing, as a full disk would)
  db.exec("DROP TABLE log_bytes; DROP TABLE log_bytes_done; CREATE INDEX log_bytes ON meta (value)");
  const beforeRows = treesOf(db);
  db.close();
  const { told } = await moveTrees("ts", file);
  assert.deepEqual(told.filter(t => t.task.startsWith("md.")).map(t => [t.task, t.outcome]), [["md.copy", "done"], ["md.swap", "done"]]);
  const after = new DatabaseSync(file);
  assert.equal(after.prepare("SELECT wr FROM pragma_table_list WHERE name = 'md_kept'").get().wr, 0);
  assert.equal(after.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'md_kept_v2' OR name GLOB 'md_copy_*' OR name GLOB 'log_bytes_md_kept_*'").get().n, 0);
  assert.equal(after.prepare("SELECT value FROM meta WHERE key = 'md_kept_copy'").get(), undefined);
  assert.equal(after.prepare("SELECT count(*) n FROM sqlite_master WHERE type = 'table' AND name IN ('log_bytes', 'log_bytes_done')").get().n, 0);
  assert.deepEqual(treesOf(after), beforeRows);
  assert.equal(after.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  after.close();
});

test("md_kept discards a partial count cursor and counts each replacement once", async () => {
  for (const who of ["ts", "pion"]) {
    const file = oldTrees(`count-${who}.db`, 140);
    const before = new DatabaseSync(file);
    before.exec(LOG_COUNT_CURSOR);
    before.exec(`DELETE FROM log_bytes_done WHERE tbl = 'md_kept';
      DELETE FROM log_bytes WHERE tbl = 'md_kept';
      INSERT INTO pc_log_count VALUES ('md_kept','ws/a','t:7','002');
      INSERT INTO log_bytes SELECT 'md_kept',station,of,sum(size) FROM md_kept WHERE station = 'ws/a' AND key <= '002' GROUP BY station,of;`);
    for (const [, stmt] of logCountCursorTriggers("md_kept")) before.exec(stmt);
    before.close();
    await moveTrees(who, file);
    const db = new DatabaseSync(file);
    assert.equal(db.prepare("SELECT count(*) n FROM pc_log_count WHERE tbl = 'md_kept'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'pc_log_count_md_kept_*'").get().n, 0);
    db.exec("INSERT OR REPLACE INTO md_kept VALUES ('ws/a','001','s:9',2,4,'[]')");
    checkMoved(db);
    db.close();
  }
});
