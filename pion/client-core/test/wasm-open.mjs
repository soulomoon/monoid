// Use the real OPFS pool on a fresh origin. A signed-out core opens only its two databases.
// Exercise the account database names directly over the same bsh_ask ABI, without logging in.
import { dbName } from "../../../client/core-ts/src/data.ts";
import { run } from "../../../client/core-ts/test/run.ts";
import { CORE_LOCK, loadSqlite } from "../../../web/src/core/sqlite.ts";
import { syncDatabases } from "./wasm-accounts.mjs";
import { heavyRead } from "./wasm-budget.mjs";

const check = (ok, why) => { if (!ok) throw new Error(why) };
const names = ["试_1", "试_5f1", "one", "two", "three", "four", "five"].map(dbName);

const target = dbName("试/1");
const root = "/stillfail-core";

export function legacyDatabases(seed, web) {
  return navigator.locks.request(CORE_LOCK, async () => {
    const pool = await loadSqlite(true);
    const host = web(async () => pool);
    const values = [];
    try {
      check(names[0] === "account-_e8_af_95_5f1" && names[1] === "account-_e8_af_95_5f5f1", "encoding");
      let attempts = 0;
      const broken = web(async () => ({
        ...pool,
        open() { attempts++; throw new Error("injected open failure") },
        memory() { throw new Error("unexpected fallback") },
      }));
      try {
        await run(broken.openDb(names[0]));
        throw new Error("opening failure ignored");
      } catch (e) {
        check(attempts === 1 && e.message.includes("injected open failure"), "lost opening failure");
      }
      for (const [i,name] of names.entries()) {
        if (seed && i >= 2) break;
        const db = await run(host.openDb(name));
        try {
          if (seed) {
            db.exec("CREATE TABLE owned(n INTEGER)");
            db.run("INSERT INTO owned VALUES(?)", [10 + i]);
          }
          const n = db.all("SELECT n FROM owned")[0][0];
          check(n === (seed ? 10 : 20) + i && db.all("PRAGMA integrity_check")[0][0] === "ok", "legacy readback");
          values.push(n);
        } finally { db.close() }
      }
      if (seed) {
        await run(host.storageSet("device/choice", new TextEncoder().encode('{"probe":17}')));
        return {values, attempts};
      }
      const db = await run(host.openDb(target));
      try {
        const rebuilt = db.all("SELECT n FROM replacement")[0][0];
        const choice = JSON.parse(new TextDecoder().decode(await run(host.storageGet("device/choice"))));
        check(rebuilt === 73 && choice.probe === 17 && db.all("PRAGMA integrity_check")[0][0] === "ok", "peer readback");
        return {values, attempts, rebuilt, probe:choice.probe};
      } finally { db.close() }
    } finally { pool.pause() }
  });
}

function noLock(owner) {
  for (const name of [":memory:", names[0]]) {
    try { owner.open(name) } catch (e) { if (e.message.includes("worker lock")) continue; throw e }
    throw new Error("opened without the lock");
  }
}

// Queue stop from inside the actual import. Both a failed reservation and a successful
// open must return through the original stack before another Web Lock owner proceeds.
export async function stopOnOpen(core, report, fail) {
  const events = [];
  let stop, next;
  await core.interrupted(async (runtime, _mem, _shell, start, pool) => {
    const { open, pause } = pool;
    // Simulate a full pool so drive-kept exercises the async open() fallback across stop().
    pool.freeCapacity = () => 0;
    pool.open = async path => {
      check(!stop, "retried open");
      events.push("reserve");
      next = navigator.locks.request(CORE_LOCK, () => events.push("next"));
      stop = runtime.stop().then(() => events.push("stopped"));
      events.push("stop.request");
      if (fail) {
        await Promise.resolve();
        events.push("refused");
        throw new Error("injected reserve failure");
      }
      const db = await open(path);
      events.push("reserved");
      events.push("open");
      const close = db.close.bind(db);
      db.close = () => { events.push("close"); return close() };
      return db;
    };
    pool.pause = () => { pause(); events.push("paused") };
    await start();
    await stop;
    const [memory, drive] = report.starts[0].opens;
    check(memory.name === ":memory:" && !memory.suspended && drive.name === "drive-kept" && drive.suspended, "bad opens");
    if (fail) {
      // drive_kept_host.pion logs one warning and continues without a drive cache.
      const expected = report.failures.shift();
      check(drive.error === "injected reserve failure" && expected?.join() === "sql.open," + drive.error &&
        report.counts.pion_core_log_warn === 1, "unreported reservation failure");
    }
  }, events);
  await next;
  check(events.join() === ["reserve","stop.request",...(fail ? ["refused"] : ["reserved","open"]),
    "started",...(fail ? [] : ["close"]),"stopped","store.close","owner.callback.exit","paused","next"].join(),
    "open crossed stop: " + events);
  return {events, opens:report.starts[0].opens};
}

function refused(owner, mem, dir) {
  try { owner.deleteDatabase(mem, dir, target) }
  catch (e) { if (e.message.includes("directory lock")) return; throw e }
  throw new Error("deleted without directory ownership");
}

export async function openDatabases(core, owner, report, info, store) {
  noLock(owner);
  await core.session(() => core.sync(95), async (_drive, step, ask, _driveId, pool) => {
    info.step = step;
    check(!report.missing.length && !report.failures.length, "unexpected startup import");
    check(info.paths.join() === "/drive-kept.sqlite3" && info.memoryOpens === 1, "unexpected startup database");
    const {open, openSync, unlink} = pool;
    const paths = [];
    pool.unlink = path => { paths.push(path); return unlink(path) };
    const remove = name => ask("sql.delete", {name});
    const request = name => ask("sql.open", {name});
    for (const name of ["drive", "account-", "account-../x", "account-_61", "account-_5F", "account-_ff", "account-试", "account-_"]) {
      check(request(name).error === "Invalid Pion database name", "accepted invalid name");
      check(remove(name).error === "Invalid Pion database name", "accepted invalid delete");
    }
    refused(owner, core.mem, "/other");
    refused(owner, {...core.mem}, root);
    check(remove(":memory:").error && remove("drive-kept").error && remove(null).error && !paths.length, "non-account delete");
    for (const path of ["/databases", "/other/databases", root + "/databases/", root + "/databases/x", "\ufeff" + root + "/databases"]) {
      check(await syncDatabases(core, path) === -1, "accepted " + path);
    }
    const missing = ask("sql.delete", {name:"account-missing"});
    const synced = await syncDatabases(core);
    check(missing.value === null && synced === 0, JSON.stringify({missing, synced}));
    paths.length = 0;
    check(info.reserves.length === 0, "invalid request touched the pool");
    let attempts = 0, closed = 0;
    pool.open = async () => { attempts++; throw new Error("injected open failure") };
    if (openSync) pool.openSync = () => { attempts++; throw new Error("injected open failure") };
    check((await request(names[0])).error === "injected open failure" && attempts === 1, "retried an open");
    pool.open = async path => {
      const raw = await open(path);
      return {exec() { throw new Error("injected PRAGMA failure") }, close() { closed++; raw.close() }};
    };
    if (openSync) pool.openSync = path => {
      const raw = openSync(path);
      return {exec() { throw new Error("injected PRAGMA failure") }, close() { closed++; raw.close() }};
    };
    check((await request(names[0])).error === "injected PRAGMA failure" && closed === 1, "failed PRAGMA leaked");
    pool.open = open;
    if (openSync) pool.openSync = openSync;
    info.failures = {attempts, closed};
    const handles = [];
    const read = (id, sql = "SELECT n FROM owned") => ask("sql.all", {id,sql}).value[0][0];
    const exec = (id,sql) => check(ask("sql.exec", {id,sql}).value === null, "statement failed");
    let syncOpens = 0;
    async function acquire(name) {
      const raw = request(name);
      if (!(raw instanceof Promise)) syncOpens++;
      const result = await raw;
      check(result.value?.id && info.paths.at(-1) === "/" + name + ".sqlite3", result.error ?? "wrong path");
      return result.value.id;
    }
    check(pool.journal === "wal" && pool.slots === 3, "expected WAL's three files a database");
    // Hold seven distinct files open together, in addition to drive-kept. Pre-reserved capacity opens
    // the initial accounts synchronously without JSPI, then expands the pool for the rest.
    for (const [i,name] of names.entries()) {
      const id = await acquire(name);
      handles.push(id);
      const settings = ["locking_mode","journal_mode","synchronous","cache_size","journal_size_limit","wal_autocheckpoint"].map(k => read(id, "PRAGMA " + k));
      check(settings.join() === "exclusive,wal,1,-16384,4194304,1000", "wrong file settings: " + settings);
      if (i < 2) check(read(id) === 10 + i, "missing old data");
      else exec(id, "CREATE TABLE owned(n INTEGER); INSERT INTO owned VALUES(" + (10+i) + ")");
      exec(id, "UPDATE owned SET n=n+10");
    }
    check(syncOpens > 0, "expected synchronous OPFS opens from pre-reserved pool");
    const [a,b] = handles;
    check(request(names[0]).error === "Database already open", "replaced active handle");
    check(ask("sql.begin", {id:a, budget:{steps:3000}}).value === null, "begin");
    exec(a, "UPDATE owned SET n=999");
    const cut = ask("sql.all", {id:a,sql:heavyRead}).preempted;
    check(cut?.steps === 4000 && read(b) === 21, "unisolated statement budget");
    check(ask("sql.end", {id:a,commit:true}).value.preempted.steps === 4000 && read(a) === 20, "rollback");
    for (const [i,id] of handles.entries()) {
      check(read(id) === 20 + i && read(id, "PRAGMA integrity_check") === "ok", "cross-file write");
    }
    check(ask("sql.close", {id:a}).value === null, "close");
    const again = await acquire(names[0]);
    check(again !== a && read(again) === 20 && ask("sql.all", {id:a,sql:"SELECT 1"}).error, "stale handle");
    check(info.memoryOpens === 1, "memory open count");
    info.direct = {handles, again, steps:cut.steps, simultaneous:handles.length + 1, syncOpens};
    // Delete and rebuild one account while the original seven stay open.
    const choice = await store.get("device/choice");
    check(JSON.parse(new TextDecoder().decode(choice)).probe === 17, "missing device preference");
    // Exercise the async-reserve overlap guard once by temporarily forcing freeCapacity() to 0.
    const realFree = pool.freeCapacity;
    pool.freeCapacity = () => 0;
    const pending = acquire(target);
    pool.freeCapacity = realFree;
    check(remove(target).error === "Database open in progress", "deleted during reserve");
    const id = await pending;
    exec(id, "CREATE TABLE prior(n); INSERT INTO prior VALUES(42)");
    check(remove(target).error && !paths.length && read(id, "SELECT n FROM prior") === 42, "deleted open file");
    check(ask("sql.close", {id}).value === null, "target close");
    const expected = ["", "-journal", "-wal"].map(end => "/" + target + ".sqlite3" + end);
    check(remove(target).value === null && paths.join() === expected.join(), "wrong delete paths");
    check(remove(target).value === null && paths.join() === [...expected,...expected].join(), "repeat delete");
    const barrier = store.barrier;
    let barriers = 0;
    store.barrier = () => { barriers++; throw new Error("IDB unavailable") };
    try {
      check(await syncDatabases(core) === 0 && barriers === 0, "OPFS used IDB");
      check(await syncDatabases(core, root) === -1 && barriers === 1, "root bypassed IDB");
    } finally { store.barrier = barrier }
    const fresh = await acquire(target);
    check(read(fresh, "SELECT count(*) FROM sqlite_schema") === 0 && read(b) === 21, "wrong file removed");
    exec(fresh, "CREATE TABLE replacement(n); INSERT INTO replacement VALUES(73)");
    check(await syncDatabases(core) === 0, "sync after reopen");
    check(String(await store.get("device/choice")) === String(choice), "changed device preference");
    info.deleted = {missing, synced, paths:paths.slice(), rebuilt:73, sibling:read(b)};
    paths.length = 0;

    // The shared SQL wrapper normally suppresses a raw close exception.
    pool.open = async path => {
      const raw = await open(path);
      const close = raw.close.bind(raw);
      raw.close = () => { close(); throw new Error("injected close failure") };
      return raw;
    };
    if (openSync) pool.openSync = path => {
      const raw = openSync(path);
      const close = raw.close.bind(raw);
      raw.close = () => { close(); throw new Error("injected close failure") };
      return raw;
    };
    const failed = "account-failed-close";
    const bad = await acquire(failed);
    pool.open = open;
    if (openSync) pool.openSync = openSync;
    check(ask("sql.close", {id:bad}).error === "injected close failure", "lost raw close failure");
    check(remove(failed).error && !paths.length, "deleted after failed close");

    // In the real VFS, the mapping has already gone when flush throws.
    const damaged = "account-flush";
    const fault = await acquire(damaged);
    exec(fault, "CREATE TABLE before_flush(n)");
    check(ask("sql.close", {id:fault}).value === null, "fault close");
    const proto = FileSystemSyncAccessHandle.prototype, flush = proto.flush;
    proto.flush = () => { throw new Error("injected flush failure") };
    try { info.flush = remove(damaged).error } finally { proto.flush = flush }
    check(info.flush === "injected flush failure" && remove(damaged).error === info.flush && paths.length === 1,
      "acknowledged uncertain unlink");
    check(await syncDatabases(core) === -1 && await syncDatabases(core, root) === 0, "lost OPFS error or poisoned IDB");
    // Leave these open for bsh_stop. pauseVfs rejects a leak.
  });
  noLock(owner);
  refused(owner, core.mem, root);
  check(await syncDatabases(core) === -1, "sync after release");
  return {closed:true};
}
