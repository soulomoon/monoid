// Each caller runs in a fresh worker on a test-only origin. The seed and reader use the old host.
import { run } from "../../../client/core-ts/test/run.ts";
import { WebStorage } from "../../../web/src/core/web-idb.ts";
import { SqlMeter } from "../../../web/src/core/sql-meter.ts";
import { t } from "../../../client/core-ts/src/i18n.ts";
import { CORE_LOCK } from "../../../web/src/core/sqlite.ts";
import { pionDirectory } from "../../../web/src/core/pion-directory.ts";
import { hasPionJSPI } from "../../../web/src/core/pion-host.ts";
import { instance } from "./wasm-session.mjs";
import { memoryDatabase } from "./wasm-db.mjs";
import { probe } from "./wasm-jspi.mjs";

const check = (ok, reason) => { if (!ok) throw new Error(reason) };
const encode = value => new TextEncoder().encode(JSON.stringify(value));
const decode = bytes => JSON.parse(new TextDecoder().decode(bytes));
const database = "stillfail-core";

function open(version, upgrade) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(database, version);
    req.onupgradeneeded = () => upgrade?.(req.result);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

// The caller holds CORE_LOCK across both IDB and SQLite.
export async function legacyStorage(host, seed) {
  if (seed) {
    const old = await open(1, db => db.createObjectStore("values").put(new Uint8Array([0,255]).buffer, "old"));
    old.close();
    check(String(await run(host.storageGet("old"))) === "0,255", "v1 bytes lost");
    const db = await open(2);
    check(db.objectStoreNames.contains("records"), "missing records store");
    db.close();
    await run(host.storageSet("device/choice", encode({probe:17})));
    await run(host.storageSet("empty", new Uint8Array()));
    await run(host.storageSet("stop-marker", new Uint8Array([1])));
    return { upgraded:true, capability:await probe(), available:hasPionJSPI() };
  }
  const choice = decode(await run(host.storageGet("device/choice")));
  const adb = decode(await run(host.storageGet("adb-on")));
  check(choice.probe === 17 && adb === false, "lost device documents");
  check((await run(host.storageGet("empty"))).length === 0, "lost empty bytes");
  check(await run(host.storageGet("missing")) === null, "missing read");
  check(String(await run(host.storageGet("old"))) === "0,255", "old field changed");
  const { connSeq } = decode(await run(host.storageGet("device/conn_seq_floor")));
  check(Number.isSafeInteger(connSeq), "lost connection floor");
  return { preserved:true, adb, connSeq };
}

// Observe the real Wasm imports without counting observations as calls by the core.
function messages(peer) {
  const other = peer.bindings.mb_core_queued_word();
  let word, sent, queued, wait, stats, earliest, latest;
  return {
    pause(core, shell, memory, api, suspended) {
      const pos = api.mb_core_queued_word();
      word ??= pos;
      queued = shell.imports.mb_core_queued;
      wait = api.mb_core_taken_wait_ms;
      stats = { suspended, stable:pos === word, counts:[Number(queued())], replies:[], waits:[] };
      earliest = performance.now();
      sent = Promise.all([181,182].map(id => {
        const result = core.send(JSON.stringify({id, call:"client.syncAuth"}));
        if (id === 181) memory.grow(1);
        stats.counts.push(Number(queued()));
        return result;
      }));
      latest = performance.now();
      const bytes = peer.mem.view(other, 8n);
      stats.other = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true));
      stats.duringPause = Number(wait());
    },
    reply(m) {
      if (![181,182].includes(m.id)) return;
      check(m.ok === null, "queued syncAuth failed");
      stats.replies.push(m.id);
      stats.counts.push(Number(queued()));
      const ms = Number(wait());
      check(ms <= Math.floor(performance.now() - earliest), "wait exceeds time since enqueue");
      stats.waits.push(ms);
    },
    async drain(returned) {
      // Both sends were behind start and its first queued wake.
      const lower = Math.floor(returned - latest);
      await sent;
      check(stats.suspended && stats.stable && !stats.other && !stats.duringPause, "mixed owners or wake");
      check(stats.counts.join() === "0,1,2,1,0" && stats.replies.join() === "181,182", "send order");
      check(stats.waits.every(ms => ms >= lower), "lost wait during suspension");
      check(wait() === 0n && queued() === 0n, "still handling a message");
      return stats;
    },
    stopped() {
      check(wait() === 0n, "wait crossed stop");
      try { queued() } catch (e) { if (/Missing Pion queue counter/.test(e.message)) return; throw e }
      throw new Error("shell retained queue after stop");
    },
  };
}

function ranks({mem, bindings}, legacy) {
  const names = ["file10","file2","FILE2","café","cafe","café","file02"];
  const data = encode({names}), len = BigInt(data.length);
  const ptr = mem.alloc(len), out = mem.alloc(8n);
  mem.view(ptr, len).set(data);
  const result = bindings.pion_core_collate_names(ptr, len, out);
  const bytes = mem.view(out, 8n);
  const size = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
  const {value} = decode(mem.view(result, size));
  bindings.pion_core_secure_free(result, size);
  mem.free(ptr);
  mem.free(out);
  check(value.join() === legacy.collate(names).join(), "WebHost collation mismatch");
  return value;
}

export async function persistent(file, legacy) {
  const { createPionRuntime } = await import("/pion_wasm_rt.mjs");
  const { default: init } = await import("/sqlite.mjs");
  const meter = new SqlMeter();
  const make = memoryDatabase(await init(), meter);
  const module = await WebAssembly.compileStreaming(fetch(file));
  const store = new WebStorage(t);
  const reports = [];
  const dir = "/stillfail-core";
  const owner = pionDirectory(dir, CORE_LOCK);
  const peer = await instance(module, createPionRuntime, make, dir, store, [], meter, owner, true);
  const core = await instance(module, createPionRuntime, make,
    dir, store, reports, meter, owner, true, messages(peer));
  const r = reports[0];
  try {
    for (const id of [91,92]) {
      await core.session(() => core.sync(id));
      await store.close();
    }
    check(!r.missing.length && !r.failures.length, "unexpected host call");
    check(r.starts[0].adb.join() === "write false" && r.starts[1].adb.join() === "read false", "adb-on readback");
    check(r.starts[0].idb.choiceCommits === 1 && r.starts[0].idb.timers === 1, "choice not committed before start");
    check(r.starts[1].idb.choiceCommits === 0, "restart overwrote choice");
    for (const {idb,fetches,remaining} of r.starts) {
      check(idb.choiceReads === 1, "missing choice read");
      check(idb.suspensions > 0 && idb.returns === idb.suspensions && idb.queued > 0, "missing suspension");
      check(fetches === 1 && !remaining, "undrained host calls");
    }
    return {starts:r.starts, writes:r.writes, ops:r.ops, counts:r.counts, ranks:ranks(core, legacy)};
  } catch (error) {
    return {error:error.stack, starts:r.starts, writes:r.writes, ops:r.ops, failures:r.failures, trace:r.trace};
  } finally {
    await store.close();
  }
}

// Cancel a real transaction *after* its request succeeds. A request-level acknowledgement
// would falsely report success. This only runs in the isolated fault-injection worker.
async function abortAfterRequest(operation, key, action) {
  const proto = IDBObjectStore.prototype;
  const original = proto[operation];
  const events = [];
  proto[operation] = function (...args) {
    const request = original.apply(this, args);
    if (this.name === "values" && args.at(-1) === key) {
      this.transaction.addEventListener("abort", () => events.push("abort"));
      request.addEventListener("success", () => {
        events.push("success");
        this.transaction.abort();
      });
    }
    return request;
  };
  try {
    await action().then(() => events.push("resolved"), () => events.push("rejected"));
    check(events.join() === "success,abort,rejected", operation + " " + events);
    return events;
  } finally {
    proto[operation] = original;
  }
}

export function verifyIDBErrors(host) {
  return navigator.locks.request(CORE_LOCK, async () => {
    const store = new WebStorage(t);
    try {
      const choice = "device/choice", adb = "adb-on";
      const get = await abortAfterRequest("get", choice, () => store.get(choice));
      const put = await abortAfterRequest("put", choice, () => store.set(choice, encode({probe:18})));
      const del = await abortAfterRequest("delete", adb, () => store.delete(adb));
      const oldGet = await abortAfterRequest("get", adb, () => run(host.storageGet(adb)));
      check(decode(await store.get(choice)).probe === 17 && decode(await store.get(adb)) === false, "aborted write persisted");
      check((await store.get("empty")).length === 0 && await store.get("missing") === undefined, "bad absence");
      await store.set("temp", new Uint8Array([9]));
      await store.delete("temp");
      await store.close();
      check(await store.get("temp") === undefined, "uncommitted delete");
      // Both cached connections must release on versionchange. A newer database is unreadable,
      // never treated as an empty version 2 store and never recreated.
      const newer = await open(3);
      newer.close();
      async function refused() {
        try {
          await store.get(choice);
        } catch (error) {
          if (error.name === "VersionError") return error;
          throw error;
        }
        throw new Error("version mismatch treated as missing");
      }
      // A single failing open must reach both readers with the same request error.
      const [first, concurrent] = await Promise.all([refused(), refused()]);
      check(first === concurrent, "concurrent readers opened separate connections");
      const fresh = await refused();
      check(fresh !== first, "failed reopen stayed cached");
      await store.close();
      await store.close();
      const again = await refused();
      check(again !== fresh, "closed connection reused");
      // Detach a pending open, then start another before the first error is delivered.
      const detached = refused();
      const closing = store.close();
      const next = refused();
      const oldError = await detached;
      const [nextError, joined] = await Promise.all([next, refused(), closing]);
      check(nextError !== oldError && nextError === joined, "old failure evicted the new open");
      const db = await open(3);
      const req = db.transaction("values").objectStore("values").get(choice);
      await new Promise((resolve, reject) => { req.onsuccess = resolve; req.onerror = reject });
      db.close();
      check(decode(req.result).probe === 17, "version mismatch reset data");
      return { get, put, del, oldGet, refused:first.name, afterClose:again.name, shared:true, version:3, preserved:true };
    } finally {
      await store.close();
    }
  });
}
