// One fresh profile per case. Only the owner can close the first worker's handles.
// All faults are at the JS boundary of the original module.
import { CORE_LOCK, loadSqlite } from "../../../web/src/core/sqlite.ts";
import { pionSqliteOwner } from "../../../web/src/core/pion-sqlite.ts";
import { run } from "../../../client/core-ts/test/run.ts";

const check = (ok, message) => { if (!ok) throw new Error(message) };
const rejected = async p => { try { await p } catch (e) { return e } throw new Error("expected failure") };

export async function shutdownCase(mode, dir, owner, core, report, store) {
  const events = [];
  const trap = new WebAssembly.RuntimeError("interrupted " + mode);
  const work = new Error("callback"), close = new Error("close"), pause = new Error("pause"), release = new Error("release");
  const many = mode === "multiple";
  let runtime, stale, stopped;
  const unbound = pionSqliteOwner(dir);
  const noUse = async () => { throw new Error("used unbound pool") };
  check((await rejected(unbound.run(noUse))).message.includes("requires a core"), "missing binding");
  const rebind = () => {
    try { owner.bind(noUse, noUse) } catch (e) { if (e.message.includes("already bound")) return }
    throw new Error("rebound owner");
  };
  rebind();
  report.database = (name, db) => {
    events.push("open " + name);
    const original = db.close.bind(db);
    db.close = () => {
      events.push("close " + name);
      original();
      if (many && name === "drive-kept") throw close;
    };
  };
  if (mode === "start") report.opened = name => {
    if (name === "drive-kept") { events.push("start.trap"); throw trap }
  };
  if (mode === "stop" || many) report.beforeStop = () => {
    delete report.beforeStop;
    events.push("stop.trap");
    throw trap;
  };
  const error = await rejected(core.owned(async (api, pool, ask) => {
    runtime = api;
    const original = pool.pause;
    pool.pause = () => {
      events.push("pause");
      if (many) throw pause;
      original();
      events.push("paused");
    };
    if (many) await store.set("accounts", new TextEncoder().encode("[]"));
    if (mode === "callback") {
      await api.stop();
      check(await api.start("", "", false) === 0, "accepted empty directory");
      await api.stop();
      check(!report.counts.bsh_stop, "stopped an absent shell");
    }
    stale = api.onWake;
    check(await api.start(dir, "", false) === 1, "startup");
    events.push("started");
    const drive = report.starts[0].opens.find(o => o.name === "drive-kept").value;
    const result = ask("sql.exec", {...drive, sql:"CREATE TABLE stop_proof(n INTEGER); INSERT INTO stop_proof VALUES(73)"});
    check(result.value === null && ask("sql.all", {...drive, sql:"SELECT n FROM stop_proof"}).value[0][0] === 73, "commit");
    events.push("committed 73");
    if (many) {
      check((await ask("sql.open", {name:"account-fixture"})).value.id > 0, "extra open");
      const ptr = core.directoryApi.pion_core_accounts_data();
      check(ptr !== 0n, "missing directory buffer");
      const free = core.mem.free;
      core.mem.free = p => {
        free(p);
        if (p === ptr) { events.push("release"); throw release }
      };
    }
    if (mode !== "stop") { events.push("callback.throw"); throw work }
    events.push("stop.request");
    stopped = api.stop();
    check(api.stop() === stopped, "duplicate stop");
    const cause = await rejected(stopped);
    check(cause === trap, "wrong stop failure");
    events.push("callback.trap");
    throw cause;
  }));
  events.push("lock.rejected");
  check(!(await navigator.locks.query()).held.some(l => l.name === CORE_LOCK), "lock not released");
  rebind();
  check((await rejected(owner.run(noUse))).message.includes("requires a core"), "reused binding");
  const before = JSON.stringify(report.counts);
  check(await stale() === -1n, "wake survived");
  if (mode !== "callback") {
    check(await rejected(runtime.start(dir, "", false)) === trap, "restarted a trapped instance");
    check(await rejected(runtime.send("{}")) === trap, "sent after trap");
    check(await rejected(runtime.stop()) === trap, "lost trap");
    if (stopped) check(stopped === runtime.stop(), "owner replaced stop");
  }
  check(JSON.stringify(report.counts) === before, "reentered retired core");
  if (many) {
    const expected = [work, trap, close, pause, release];
    check(error instanceof AggregateError && error.errors.length === expected.length &&
      expected.every((e,i) => e === error.errors[i]), "shutdown errors out of order: " + error.errors);
  } else check(error === (mode === "callback" ? work : trap), "lost first error: " + error);
  const stops = report.counts.bsh_stop ?? 0;
  const releases = report.counts.pion_core_dir_owner_lock_release ?? 0;
  check(stops === Number(mode !== "start") && releases === Number(mode === "callback"), "stop or release count");
  const names = events.filter(e => e.startsWith("close "));
  check(names.join() === "close :memory:,close drive-kept" + (many ? ",close account-fixture" : ""), "wrong closes " + events);
  check(events.indexOf(names.at(-1)) < events.indexOf("pause") && events.includes("paused") === !many, "pause order");
  check(!report.failures.length && !report.missing.length, "unexpected imports");
  return {mode, events, stops, releases, errors:(error.errors ?? [error]).map(e => e.message)};
}

export function takeover(web) {
  return navigator.locks.request(CORE_LOCK, async lock => {
    const pool = await loadSqlite(true);
    const db = await run(web(async () => pool).openDb("drive-kept"));
    try {
      return { lock: lock.name, integrity: db.all("PRAGMA integrity_check")[0][0], value: db.all("SELECT n FROM stop_proof")[0][0] };
    } finally { db.close(); pool.pause() }
  });
}
