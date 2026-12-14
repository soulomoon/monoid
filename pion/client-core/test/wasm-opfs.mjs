// One module worker per tab. Only the holder opens the SAH pool. All databases and Web Locks
// live on a fresh loopback origin. No live account or network operations.
import { legacyDatabases, openDatabases, stopOnOpen } from "./wasm-open.mjs";
import { legacyAccounts, writeAccounts, verifyAccounts, stopOnBarrier } from "./wasm-accounts.mjs";
import { legacyStorage, persistent, verifyIDBErrors } from "./wasm-idb.mjs";
import { WebStorage } from "../../../web/src/core/web-idb.ts";
import { t } from "../../../client/core-ts/src/i18n.ts";
import { shutdownCase, takeover } from "./wasm-shutdown.mjs";
import { stopDuringWrite } from "./wasm-stop.mjs";
import { heavyRead } from "./wasm-budget.mjs";
import { WebHost, WEB_METER } from "@stillfail/core-ts/web";
import { run } from "../../../client/core-ts/test/run.ts";
import { CORE_LOCK, loadSqlite, setSqliteJournal } from "../../../web/src/core/sqlite.ts";
import { pionSqliteOwner } from "../../../web/src/core/pion-sqlite.ts";
import { instance } from "./wasm-session.mjs";

const check = (ok, message) => { if (!ok) throw new Error(message) };
const name = "drive-kept";
const dir = "/stillfail-core";
const scalar = (sql, query) => sql.all(query)[0]?.[0];
const elapsed = from => Math.round((performance.now() - from) * 10) / 10;

function web(load) {
  return new WebHost(() => { throw new Error("Unexpected UI output") }, false, load);
}

function inspect(db, expected) {
  const bytes = scalar(db, "SELECT bytes FROM part_bytes WHERE id='marker'");
  const integrity = scalar(db, "PRAGMA integrity_check");
  check(bytes === expected && integrity === "ok", "lost committed count or damaged database");
  check(scalar(db, "SELECT count(*) FROM pragma_table_info('saved') WHERE name='mtime'") === 1, "missing migration");
  return { bytes, integrity };
}

async function legacy(seed, count) {
  const start = performance.now();
  const action = navigator.locks.request(CORE_LOCK, async () => {
    const acquiredMs = elapsed(start);
    const pool = await loadSqlite(true);
    let db;
    try {
      const host = web(async () => pool);
      db = await run(host.openDb(name));
      const openedMs = elapsed(start);
      const storage = await legacyStorage(host, seed);
      storage.accounts = await legacyAccounts(host, seed);
      if (seed) {
        // The previous schema had no saved.mtime and no part_bytes. Pion must read this actual
        // row and derive the count in its own migration, without a test write on the Pion side.
        db.exec(`CREATE TABLE part(id TEXT NOT NULL, at INTEGER NOT NULL, length INTEGER NOT NULL,
          key TEXT NOT NULL, PRIMARY KEY(id, at, length));
          CREATE TABLE saved(id TEXT PRIMARY KEY, at TEXT NOT NULL, size INTEGER NOT NULL, type TEXT NOT NULL)`);
        check(db.run("INSERT INTO part VALUES('marker',0,?,'local')", [count]) === 1, "seed");
        check(scalar(db, "SELECT count(*) FROM sqlite_schema WHERE name='part_bytes'") === 0, "expected old schema");
        return { acquiredMs, openedMs, storage, seed: count };
      }
      const result = inspect(db, count);
      const committed = scalar(db, "SELECT n FROM budget_probe");
      check(committed === 41, "lost budgeted commit or exposed a rolled-back write");
      check(scalar(db, "SELECT length FROM part WHERE id='marker'") === count, "lost original row");
      db.run("UPDATE part SET length=? WHERE id='marker'", [count + 1]);
      check(scalar(db, "SELECT bytes FROM part_bytes WHERE id='marker'") === count + 1, "Pion trigger missing");
      return { acquiredMs, openedMs, storage, ...result, committed, trigger: count + 1 };
    } finally {
      db?.close();
      pool.pause();
    }
  });
  if (!seed) postMessage({ waiting: true });
  const result = await action;
  return { ...result, totalMs: elapsed(start) };
}

// Use the handle opened by Pion. Leave the last step for bsh_stop or Worker termination.
function checkBudget(ask, id) {
  const sql = (op, args = {}) => ask("sql." + op, {id, ...args});
  const begin = steps => check(sql("begin", {budget:{steps}}).value === null, "begin failed");
  const write = text => check(sql("exec", {sql:text}).value === null, "write failed");
  const read = () => sql("all", {sql:"SELECT n FROM budget_probe"}).value[0][0];
  begin(200000);
  write("CREATE TABLE budget_probe(n INTEGER); INSERT INTO budget_probe VALUES(41)");
  check(sql("all", {sql:heavyRead}).value[0][0] === 12502500, "budgeted read");
  const {steps} = sql("end", {commit:true}).value;
  check(steps > 0 && steps <= 200000, "missing progress count");
  begin(3000);
  write("UPDATE budget_probe SET n=42");
  const {preempted} = sql("all", {sql:heavyRead});
  check(preempted.by === "steps" && preempted.steps === 4000, "step did not expire");
  const held = sql("run", {sql:"UPDATE budget_probe SET n=43"});
  const end = sql("end", {commit:true}).value;
  check(JSON.stringify(held) === JSON.stringify({preempted}) && JSON.stringify(end) === JSON.stringify(held), "lost interruption");
  check(read() === 41, "interrupted step leaked a write");
  begin(200000);
  write("UPDATE budget_probe SET n=44");
  write("UPDATE part SET length=999 WHERE id='marker'");
  check(read() === 44 && sql("inTransaction").value === true, "expected open step");
  return {steps, preempted, uncommitted:44};
}

async function pion({file, count, mode, role, abort}) {
  const start = performance.now();
  const { createPionRuntime } = await import("/pion_wasm_rt.mjs");
  const module = await WebAssembly.compileStreaming(fetch(file));
  const compiledMs = elapsed(start);
  const owner = pionSqliteOwner(dir);
  const reports = [];
  const paths = [], reserves = [];
  const info = { compiledMs, paths, reserves };
  const runOwner = owner.run;
  owner.run = use => runOwner(async pool => {
    info.poolMs = elapsed(start);
    const { reserve, open, openSync, memory } = pool;
    pool.reserve = n => { reserves.push(n); return reserve(n) };
    pool.open = path => { paths.push(path); return open(path) };
    if (openSync) pool.openSync = path => { paths.push(path); return openSync(path) };
    pool.memory = () => { info.memoryOpens = (info.memoryOpens ?? 0) + 1; return memory() };
    return use(pool);
  });
  const store = new WebStorage(t);
  const core = await instance(module, createPionRuntime, owner.open, dir, store, reports, WEB_METER, owner, true);
  if (role === "shutdown") return shutdownCase(mode, dir, owner, core, reports[0], store);
  if (role === "db-open" || role === "db-stop") {
    const report = reports[0];
    const result = role === "db-open" ? await openDatabases(core, owner, report, info, store) :
      await stopOnOpen(core, report, abort);
    return { ...info, ...result, counts:report.counts, totalMs:elapsed(start) };
  }
  if (role === "barrier") return stopOnBarrier(core, abort, reports[0]);
  if (role === "interrupt") {
    const result = await stopDuringWrite(core.interrupted, abort, core.frames);
    return { ...info, ...result, counts:reports[0].counts, totalMs:elapsed(start) };
  }
  const first = role === "boot";
  await core.session(async () => {
    await core.sync(first ? 81 : 82);
    check(!core.hasRow(), "memory database was not fresh");
    core.insert();
  }, async (drive, step, ask, id) => {
    const r = reports[0];
    check(!r.failures.length && !r.missing.length && step.fetches === 1 && !step.remaining, "unexpected host result");
    check(paths.join() === "/drive-kept.sqlite3" && reserves.length === 0 && info.memoryOpens === 1, "wrong pool reservation");
    check(step.opens.length === 2 && step.opens.every(o => o.value?.id && !o.suspended), "unexpected open");
    const settings = ["locking_mode", "journal_mode", "synchronous", "cache_size", "journal_size_limit"].map(k => scalar(drive, "PRAGMA " + k));
    check(settings.join() === "exclusive,truncate,1,-16384,4194304", "wrong PRAGMAs: " + settings);
    info.settings = settings;
    check(!scalar(drive, "SELECT count(*) FROM sqlite_schema WHERE name='isolated'"), "memory write escaped");
    const result = inspect(drive, count);
    try {
      drive.all("SELECT * FROM absent_test_table");
      throw new Error("read failure ignored");
    } catch (e) {
      check(/no such table/i.test(e.message), "read error changed");
      info.readFailed = true;
    }
    check(step.existing === !first && step.adb.join() === (first ? "write false" : "read false"), "wrong adb-on");
    check(step.idb.choiceReads === 1 && step.idb.choiceCommits === Number(first), "wrong device choice");
    check(step.idb.suspensions > 0 && step.idb.returns === step.idb.suspensions, "unbalanced suspension");
    check(step.accounts?.[0].join() === "sync_dir,0" && step.accounts[1].join() === "read,1", "accounts not read");
    info.step = step;
    info.counts = r.counts;
    info.bytes = result.bytes;
    info.integrity = result.integrity;
    if (first) return;
    info.budget = checkBudget(ask, id);
    check(scalar(drive, "SELECT bytes FROM part_bytes WHERE id='marker'") === 999, "expected dirty transaction");
    const proceed = new Promise(resolve => { self.onmessage = e => { if (e.data === "write") resolve() } });
    postMessage({ ...info, readyMs: elapsed(start) });
    await proceed;
    info.accountWrite = await writeAccounts(core, mode);
    if (mode === "committed") {
      postMessage(info.accountWrite);
      // Keep the OPFS transaction open until the page terminates this worker.
      await new Promise(() => {});
    }
  });
  return { ...info, closed:true, totalMs:elapsed(start) };
}

async function receive({ data }) {
  // Each journal as asked, whatever this browser would choose (sqlite.ts): the Pion core opens the databases the
  // TypeScript host seeded in TRUNCATE in WAL (db-open), and that host reads them back after in TRUNCATE (db-read).
  setSqliteJournal(data.role === "db-open" ? "wal" : "truncate");
  if (data.role === "alive") return {alive:true};
  if (data.role === "takeover") return takeover(web);
  if (data.role === "shutdown") return pion(data);
  if (data.role === "db-seed" || data.role === "db-read") return legacyDatabases(data.role === "db-seed", web);
  if (["interrupt", "barrier", "boot", "writer", "db-open", "db-stop"].includes(data.role)) return pion(data);
  if (data.role === "after-stop") return navigator.locks.request(CORE_LOCK, async () => {
    const pool = await loadSqlite(true);
    const host = web(async () => pool);
    let db;
    try {
      db = await run(host.openDb(name));
      check(scalar(db, "PRAGMA integrity_check") === "ok", "damaged after stop");
      check(await run(host.storageGet("stop-marker")) === null, "second operation lost");
      const adb = await run(host.storageGet("adb-on"));
      check(data.abort ? adb === null : new TextDecoder().decode(adb) === "false", "wrong transaction outcome");
      await run(host.storageSet("stop-marker", new Uint8Array([2])));
      check((await run(host.storageGet("stop-marker")))[0] === 2, "stale delete");
      return { reopened:true, integrity:"ok", rolledBack:adb === null };
    } finally { db?.close(); pool.pause() }
  });
  if (data.role === "accounts") return verifyAccounts(data, web(() => { throw new Error("unexpected SQLite open") }));
  if (["idb-seed", "idb", "idb-read", "idb-errors"].includes(data.role)) {
    const host = web(() => { throw new Error("unexpected SQLite open") });
    if (data.role === "idb") return persistent(data.file, host);
    if (data.role === "idb-errors") return verifyIDBErrors(host);
    return navigator.locks.request(CORE_LOCK, () => legacyStorage(host, data.role === "idb-seed"));
  }
  if (data.role === "seed") return legacy(true, data.count);
  check(data.role === "reader", "unknown role");
  const follower = pionSqliteOwner(dir);
  // This worker is fresh. No storage access is allowed during its nonblocking attempt.
  const calls = [];
  const guards = [[IDBFactory.prototype, "open"], [IDBObjectStore.prototype, "put"],
    [IDBObjectStore.prototype, "delete"], [StorageManager.prototype, "getDirectory"]];
  const originals = guards.map(([proto, key]) => proto[key]);
  try {
    for (const [proto, key] of guards) proto[key] = () => {
      calls.push(key);
      throw new Error("storage access without a lease");
    };
    const attempt = await follower.run(async () => { throw new Error("follower opened pool") }, false);
    check(!attempt.held && !calls.length, "concurrent owner");
  } finally {
    guards.forEach(([proto, key], i) => { proto[key] = originals[i] });
  }
  return { ...await legacy(false, data.count), followerCalls:calls };
}

// Like worker.ts, hold the tab lock before requesting the core lock. Observe
// the actual grant so the reader can join while SQLite is still starting.
async function tab(event) {
  const { role } = event.data;
  if (!["writer","reader","shutdown","takeover"].includes(role)) return receive(event);
  return navigator.locks.request("stillfail-tab-" + crypto.randomUUID(), async () => {
    if (role !== "writer") return receive(event);
    const locks = navigator.locks;
    const request = locks.request.bind(locks);
    locks.request = (name, options, run) => {
      check(name === CORE_LOCK && options.mode === "exclusive", "unexpected lock request");
      return request(name, options, lock => {
        check(lock, "no core lock");
        delete locks.request;
        postMessage({holder:true});
        return run(lock);
      });
    };
    try { return await receive(event) } finally { delete locks.request }
  });
}

self.onmessage = event => tab(event).then(r => postMessage(r), e => postMessage({ error: e.stack ?? String(e) }));
postMessage("ready");
