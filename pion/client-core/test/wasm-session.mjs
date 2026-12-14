// Signed-out module worker fixture. verify uses memory only. The two-tab test supplies its own OPFS owner.
export { probeSend } from "./wasm-payload.mjs";
import { loadPionCore, loadAsyncPionCore } from "../../../web/src/core/pion-host.ts";
import { pionShell } from "../../../web/src/core/pion-shell.ts";
import { pionDirectory } from "../../../web/src/core/pion-directory.ts";
import { SqlMeter } from "../../../web/src/core/sql-meter.ts";
import { shellAsk } from "./wasm-budget.mjs";
import { memoryDatabase } from "./wasm-db.mjs";

const pending = [
  "pion_core_former_file",
  "pion_core_kept_read", "pion_core_kept_stage", "pion_core_listen_close", "pion_core_listen_next",
  "pion_core_listen_open", "pion_core_listen_respond", "pion_core_picked_hash", "pion_core_picked_read",
  "pion_core_picked_release", "pion_core_secure_ask", "pion_core_secure_delete", "pion_core_secure_get",
  "pion_core_secure_get_many", "pion_core_secure_past", "pion_core_secure_set",
];

const decode = new TextDecoder("utf-8", {fatal:true});
const check = (ok, message) => { if (!ok) throw new Error(message) };

export async function verify(file) {
  const { createPionRuntime } = await import("/pion_wasm_rt.mjs");
  const { default: init } = await import("/sqlite.mjs");
  const sqlite = await init();
  const mod = await WebAssembly.compileStreaming(fetch(file));
  const report = { pending, instances: [] };
  try {
    const stores = new Map();
    function make(dir) {
      if (!stores.has(dir)) stores.set(dir, new Map());
      const meter = new SqlMeter();
      return instance(mod, createPionRuntime, memoryDatabase(sqlite, meter), dir, stores.get(dir), report.instances, meter);
    }
    const dir = "probe-π-" + crypto.randomUUID();
    const a = await make(dir), b = await make(dir + "-b"), contender = await make(dir);
    await a.checkAccounts();
    await a.session(async () => {
      await contender.blocked();
      a.duplicate();
      await b.session(async () => {
        a.sync(70);
        b.sync(71);
        check(a.frames.every(m => m.id !== 71) && b.frames.every(m => m.id !== 70), "mixed owners");
        a.insert();
        check(!b.hasRow(), "shared database");
      });
      check(a.hasRow(), "stopping B affected A");
      a.sync(72);
    });
    await contender.failOpen();
    await a.session(async () => {
      check(!a.hasRow(), "stale in-memory database");
      a.sync(73);
    });
    await contender.session(async () => contender.sync(74));
    for (const r of report.instances) {
      for (const step of r.starts) {
        check(step.adb.length === 1 && step.adb[0] === (step.existing ? "read false" : "write false"), "missing adb-on readback");
        check(step.fetches === 1, "missing changelog read");
      }
    }
    check(contender.adbRead(), "new owner did not read back adb-on=false");
    report.sqlite = sqlite.wasm.heap8().byteLength;
    for (const r of report.instances) check(!r.missing.length && !r.failures.length, "unexpected host call");
  } catch (e) {
    report.error = e.stack;
  }
  return report;
}

export async function instance(mod, createPionRuntime, open, dir, store, instances, meter, owner, asyncStore = false, probe) {
  const lock = "pion-test-" + dir;
  const directory = owner ?? pionDirectory(dir, lock);
  const rt = createPionRuntime();
  const counts = {}, ops = {}, frames = [], missing = [], failures = [], reads = [], writes = [];
  // Count calls from Wasm, including built-ins. Keep direct observations separate.
  const bindings = {};
  rt.imports.pion_rt = new Proxy(rt.imports.pion_rt, {
    set(target, name, fn) {
      if (typeof fn !== "function") return Reflect.set(target, name, fn); // JSPI wrapper
      bindings[name] = fn;
      target[name] = (...args) => {
        check(!suspended, "reentered while suspended: " + name);
        counts[name] = (counts[name] ?? 0) + 1;
        if (name === "bsh_stop") report.beforeStop?.();
        return fn(...args);
      };
      return true;
    },
  });
  // The compiler runtime supplies its own imports before the host binds the rest.
  for (const {name} of WebAssembly.Module.imports(mod)) {
    const builtin = rt.imports.pion_rt[name];
    if (typeof builtin === "function") rt.imports.pion_rt[name] = builtin;
  }
  let memory, sql, shell, mem, directoryApi, fail = false;
  let drive, driveId;
  const starts = [], offline = [], adb = [];
  const rejected = new Set();
  const trace = [], queue = [];
  let seq = 0;
  function mark(action, n = 0) {
    trace.push([action, n, queue.length]);
  }
  const report = { counts, ops, frames, reads, writes, missing, failures, starts, offline, adb, trace };
  instances.push(report);
  const bind = rt.bindExports;
  rt.bindExports = exp => { bind(exp); memory = exp.memory };
  let suspended = false, wakes = 0, finish, oldWake, lastWake;
  let idb;
  function idle() {
    if (finish && !queue.length && !wakes) finish();
  }
  function woke(delay) {
    check(!suspended && delay >= -1n, "reentrant or invalid wake");
    mark("wake", Number(delay));
    (starts.at(-1).wakes ??= []).push(String(delay));
  }
  function requestWake() {
    mark("notify");
    if (suspended) idb.queued++;
    const result = core.onWake();
    if (!asyncStore) return woke(result);
    if (result === lastWake) return;
    lastWake = result;
    wakes++;
    result.then(woke).catch(e => failures.push(e.message)).finally(() => { wakes--; idle() });
  }
  function received(key, bytes) {
    if (key === "device/choice" && bytes) idb.choiceReads++;
    if (key === "adb-on" && bytes) {
      if (decode.decode(bytes) !== "false") failures.push("invalid adb-on read");
      else adb.push("read false");
    }
    return bytes;
  }
  const load = asyncStore ? loadAsyncPionCore : loadPionCore;
  function receive(m) {
    frames.push(m);
    if (!asyncStore) check(bindings.mb_core_taken_wait_ms() === 0n, "synchronous send waited");
    probe?.reply(m);
  }
  const core = await load(mod, () => rt, receive, (view, access, pendingStorage) => {
    mem = access;
    shell = pionShell(mem, dir, {
      get(key) {
        reads.push(key);
        const bytes = store.get(key);
        return asyncStore ? bytes.then(value => received(key, value)) : received(key, bytes);
      },
      set(key, bytes) {
        writes.push(key);
        if (key === "adb-on" && decode.decode(bytes) === "false") adb.push("write false");
        else if (!["device/conn_seq_floor", "device/auth", "device/choice"].includes(key)) {
          failures.push("unexpected write: " + key);
          throw new Error("unapproved key");
        }
        const committed = store.set(key, bytes);
        if (asyncStore) {
          if (key !== "device/choice") return committed;
          // Hold the answer through a timer task as well as transaction completion.
          const timer = new Promise(resolve => setTimeout(() => {
            requestWake();
            idb.timers++;
            resolve();
          }, 0));
          return Promise.all([timer, committed]).then(() => { idb.choiceCommits++ });
        }
      },
      delete(key) { return store.delete(key) },
    }, name => {
      if (fail) throw new Error("injected database open error");
      function observe(db) {
        report.database?.(name, db);
        if (name === ":memory:") sql = db;
        if (name === "drive-kept") drive = db;
        return db;
      }
      const result = open(name);
      return result instanceof Promise ? result.then(observe) : observe(result);
    }, meter, requestWake, pendingStorage, { deleteDatabase: owner?.deleteDatabase });
    // The synchronous regression has its own immutable, empty test directory. It cannot use IDB.
    const accounts = asyncStore ? store : {
      sync() { check(dir.startsWith("probe-π-"), "unexpected fixture directory") },
      read() { return undefined },
    };
    directoryApi = directory.imports(mem, accounts);
    let secure;
    const host = {
      ...shell.imports,
      bsh_call(id, op, json, len, ptr, size, has) {
        if (mem.cstr(op) !== "fetch") return shell.imports.bsh_call(id, op, json, len, ptr, size, has);
        // startup.pion starts the changelog even with an empty origin. Never invoke browser fetch.
        const { method, url } = JSON.parse(decode.decode(view(json, len)));
        const path = new URL(url, self.location.href).pathname;
        offline.push({ method, path: path === "/v1/changelog" ? path : "[redacted]" });
        check(method === "GET" && path === "/v1/changelog" && !has && size === 0n, "unexpected fetch");
        rejected.add(id);
        shell.reject(id, "offline");
      },
      ...directoryApi,
      pion_core_e2e_device_mode: () => 2, // Exercise page mode in this fixture only.
      // The page mode has no app keys. Only the completion queue is open. Any key operation fails the test.
      pion_core_secure_open(ptr, len) {
        if (secure || decode.decode(view(ptr, len)) !== dir) return 0;
        secure = [];
        return 1;
      },
      pion_core_secure_take(out) { return mem.answer(secure.shift(), out) },
      pion_core_secure_close() { secure = undefined },
    };
    const missingImports = asyncStore ? pending :
      [...pending, "pion_core_accounts_remove_atomic", "pion_core_accounts_write_atomic"];
    for (const name of missingImports) {
      check(!(name in host), "duplicate " + name);
      host[name] = () => { missing.push(name); throw new Error("unimplemented " + name) };
    }
    function take(result) {
      if (!result) return result;
      const header = view(result, 13n);
      const data = new DataView(header.buffer, header.byteOffset, 13);
      const id = data.getBigUint64(0, true);
      const index = asyncStore ? queue.findIndex(r => r.id === id) : 0;
      check(index >= 0 && queue[index]?.id === id, "reply id or order");
      mark("-", queue.splice(index, 1)[0].seq);
      if (rejected.delete(id)) {
        const text = decode.decode(view(result + 13n, BigInt(data.getUint32(9, true))));
        check(header[8] === 2 && text === "offline", "missing offline failure");
      } else if (header[8] === 2) {
        failures.push(decode.decode(view(result + 13n, BigInt(data.getUint32(9, true)))));
      }
      return result;
    }
    return Object.fromEntries(Object.entries(host).map(([name, fn]) => [name, (...args) => {
      const op = name === "bsh_ask" ? mem.cstr(args[0]) : name === "bsh_call" ? mem.cstr(args[1]) : "";
      if (op) ops[op] = (ops[op] ?? 0) + 1;
      // The Wasm allocator can grow memory even on a synchronous reply.
      const dbName = op === "sql.open" ? JSON.parse(decode.decode(view(args[1], args[2]))).name : undefined;
      const result = fn(...args);
      if (name.startsWith("pion_core_accounts_") && result instanceof Promise) {
        check(asyncStore, "asynchronous accounts require JSPI");
        if (!starts.length) return result;
        suspended = true;
        return result.then(status => {
          suspended = false;
          (starts.at(-1).accounts ??= []).push([name.slice("pion_core_accounts_".length), status]);
          return status;
        });
      }
      if (name === "bsh_start") mark("start");
      if (name === "bsh_set_waiting") {
        check(args[0] === bindings.mb_core_queued_word() && shell.imports.mb_core_queued() === 0n, "stale queue");
      }
      if (name === "bsh_call") {
        queue.push({seq: ++seq, id: args[0]});
        mark("+", seq);
      }
      if (name === "bsh_stop") {
        mark("stop");
        queue.length = 0;
      }
      if (name === "bsh_ask") {
        function observe(ptr) {
          const bytes = view(args[3], 8n);
          const len = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
          // (a `sql.all.bin` frame starts with 0, where a JSON answer starts with '{')
          const raw = view(ptr, len);
          const reply = raw[0] === 0 ? {} : JSON.parse(decode.decode(raw));
          if (dbName !== undefined && starts.length) {
            (starts.at(-1).opens ??= []).push({name:dbName, suspended:result instanceof Promise, ...reply});
            if (dbName === "drive-kept") driveId = reply.value?.id;
            report.opened?.(dbName);
          }
          if (reply.error && reply.error !== "no operation sql.all.bin") failures.push([op, reply.error]);
          return ptr;
        }
        if (!(result instanceof Promise)) return observe(result);
        check(asyncStore && dbName && dbName !== ":memory:", "unexpected SQL suspension");
        suspended = true;
        memory.grow(1);
        return result.then(ptr => {
          suspended = false;
          return observe(ptr);
        });
      }
      if (name === "bsh_wait") {
        if (!(result instanceof Promise)) return take(result);
        check(asyncStore && args[0] > 0n, "suspended a synchronous poll");
        suspended = true;
        idb.suspensions++;
        if (idb.suspensions === 1) queueMicrotask(() => {
          requestWake();
          if (probe) probe.pause(core, shell, memory, bindings, suspended);
        });
        return result.then(ptr => {
          suspended = false;
          idb.returns++;
          return take(ptr);
        });
      }
      return result;
    }]));
  });
  owner?.bind?.(core.stop, shell.shutdown);
  function blocked() {
    const before = counts.bsh_start;
    check(core.start(dir, "", false) === 0, "accepted duplicate start");
    check(frames.at(-1)?.fatal?.startsWith("data_dir_locked:"), "missing lock error");
    check(before === counts.bsh_start, "started shell without lock");
  }
  async function unlocked() {
    const free = await navigator.locks.request(lock, { ifAvailable:true }, lease => Boolean(lease));
    check(free, "leaked Web Lock");
  }
  return {
    frames, mem, bindings, memory, directoryApi,
    adbRead: () => adb.includes("read false") && !adb.includes("write false"),
    async checkAccounts() {
      // Exercise the read contract on an isolated fixture before giving the core an empty store.
      const path = new TextEncoder().encode(dir);
      const len = BigInt(path.length);
      const ptr = mem.alloc(len);
      mem.view(ptr, len).set(path);
      const fixture = pionDirectory(dir, lock);
      let unreadable = false;
      const api = fixture.imports(mem, {
        sync() { if (unreadable) throw new Error("sync failed") },
        read() { if (unreadable) throw new Error("read failed"); return undefined },
      });
      try {
        check(api.pion_core_dir_owner_lock_acquire(ptr, len) === 0n, "lease required");
        await fixture.run(async held => {
          const id = api.pion_core_dir_owner_lock_acquire(ptr, len);
          check(held && id > 0n, "missing lease");
          check(api.pion_core_accounts_read(ptr, len) === 0, "absent");
          unreadable = true;
          check(api.pion_core_accounts_sync_dir(ptr, len) === -1, "directory sync error");
          check(api.pion_core_accounts_read(ptr, len) === -1, "read error treated as absent");
          api.pion_core_dir_owner_lock_release(id);
        });
      } finally { mem.free(ptr) }
    },
    duplicate: blocked,
    blocked: () => directory.run(async held => {
      check(!held, "competing Web Lock");
      blocked();
    }),
    async failOpen() {
      await directory.run(async held => {
        check(held, "lock after stop");
        fail = true;
        try {
          check(core.start(dir, "", false) === 0, "ignored open failure");
          check(frames.at(-1)?.fatal?.includes("injected database open error"), "lost open error");
          check(ops["sql.open"] === 1 && failures.length === 1 && failures[0][0] === "sql.open", "retried open");
          report.expectedError = failures.pop();
          check(counts.pion_core_dir_owner_lock_release === 1 && counts.bsh_stop === 1, "failed start leaked");
        } finally { fail = false }
      });
      await unlocked();
    },
    // Run the fault cases without a test-side stop. Only the owner can recover.
    async owned(use) {
      idb = {suspensions:0, returns:0, queued:0, choiceCommits:0, choiceReads:0, timers:0};
      starts.push({});
      try { return await directory.run(pool => use(core, pool, shellAsk(mem, shell.imports))) }
      finally { await store.close() }
    },
    async interrupted(use, events) {
      await directory.run(async pool => {
        idb = {suspensions:0, returns:0, queued:0, choiceCommits:0, choiceReads:0, timers:0};
        starts.push({});
        try {
          const stale = core.onWake;
          await use(core, mem, shell, async () => {
            check(await core.start(dir, "", false) === 1, "startup");
            events.push("started");
          }, pool);
          const n = trace.length;
          check(await stale() === -1n && trace.length === n, "wake crossed stop");
          check(counts.bsh_stop === 1 && counts.pion_core_dir_owner_lock_release === 1, "owner leaked");
          check(!failures.length && !missing.length, "unexpected import");
        } finally {
          await store.close();
          events.push("store.close", "owner.callback.exit");
        }
      });
    },
    async session(use, drained) {
      await directory.run(async held => {
        check(held, "missing Web Lock");
        const released = counts.pion_core_dir_owner_lock_release ?? 0;
        sql = drive = driveId = undefined;
        idb = { suspensions:0, returns:0, queued:0, choiceCommits:0, choiceReads:0, timers:0 };
        const step = { before: memory.buffer.byteLength, existing: asyncStore ? (await store.get("adb-on")) !== undefined : store.has("adb-on") };
        const prior = adb.length, requests = offline.length;
        starts.push(step);
        const start = performance.now();
        step.started = await core.start(dir, "", false);
        const returned = performance.now();
        if (asyncStore) step.idb = { ...idb };
        step.startMs = returned - start;
        step.memory = memory.buffer.byteLength;
        check(step.started === 1, "start");
        try {
          check(sql && drive && step.opens.length === 2, "missing database");
          step.tables = sql.all("SELECT count(*) FROM sqlite_schema WHERE type='table'")[0][0];
          check(step.tables > 0 && sql.all("PRAGMA table_info(chat)").length > 0, "schema");
          const auth = frames.at(-1);
          step.conn = auth?.auth?.conn;
          check(auth?.id === 0 && Number.isSafeInteger(step.conn), "missing handshake");
          if (oldWake) check(await oldWake() === -1n, "stale timer");
          if (asyncStore) oldWake = core.onWake;
          if (starts.length > 1) check(step.conn > starts.at(-2).conn, "connection regressed");
          memory.grow(1);
          if (probe) step.burst = await probe.drain(returned);
          await use();
          // Observe the next worker task, after the microtasks posted by this turn and its wakes.
          await new Promise(resolve => {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = () => { port1.close(); port2.close(); resolve() };
            port2.postMessage(null);
          });
          if (asyncStore) await new Promise(resolve => { finish = resolve; idle() });
          finish = undefined;
          check(JSON.parse(decode.decode(await store.get("device/conn_seq_floor"))).connSeq === step.conn, "wrong floor");
          check(!rejected.size, "offline answer not drained");
          step.adb = adb.slice(prior);
          step.fetches = offline.length - requests;
          step.remaining = queue.length;
          check(!queue.length && step.wakes?.length, "undelivered replies");
          if (drained) {
            check(Number.isSafeInteger(driveId), "missing drive handle");
            await drained(drive, step, shellAsk(mem, shell.imports), driveId, held);
          }
        } finally {
          try {
            await core.stop();
            await core.stop();
          } finally {
            if (asyncStore) await store.close();
          }
        }
        check(counts.pion_core_dir_owner_lock_release === released + 1, "directory handle leaked");
        check(await core.onWake() === -1n, "stale session");
        if (probe) probe.stopped();
      });
      if (!owner) await unlocked();
      if (oldWake) {
        const n = trace.length;
        check(await oldWake() === -1n && trace.length === n, "callback after lock release");
      }
    },
    sync(id) {
      const before = frames.length;
      const step = starts.at(-1);
      const sent = core.send(JSON.stringify({id, call:"client.syncAuth"}));
      return asyncStore ? sent.then(() => verifySync()) : verifySync();
      function verifySync() {
        check(shell.imports.mb_core_queued() === 0n && bindings.mb_core_taken_wait_ms() === 0n, "stale send");
        const handshake = frames[before];
        check(handshake?.id === 0 && handshake.auth?.conn === step.conn, "wrong auth");
        check(frames.at(-1)?.id === id && frames.at(-1).ok === null, "syncAuth reply");
        mark("sent", id);
        shell.notify(); // core_pion.c also requests a wake after handling an app message.
      }
    },
    insert() { sql.exec("CREATE TABLE isolated(i); INSERT INTO isolated VALUES(1)") },
    hasRow() { return sql.all("SELECT name FROM sqlite_schema WHERE name='isolated'").length > 0 },
  };
}
