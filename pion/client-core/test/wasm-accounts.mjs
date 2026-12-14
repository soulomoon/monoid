// Fresh origin, synthetic records only. Never use a login or a handed-on account.
import { run } from "../../../client/core-ts/test/run.ts";
import { WebStorage } from "../../../web/src/core/web-idb.ts";
import { t } from "../../../client/core-ts/src/i18n.ts";
import { CORE_LOCK } from "../../../web/src/core/sqlite.ts";
import { pionDirectory } from "../../../web/src/core/pion-directory.ts";
import { probeAuth } from "../../../web/src/mbui/auth-probe.ts";
import { SqlMeter } from "../../../web/src/core/sql-meter.ts";
import { memoryDatabase } from "./wasm-db.mjs";
import { instance } from "./wasm-session.mjs";

const check = (ok, reason) => { if (!ok) throw new Error(reason) };
const dir = "/stillfail-core";
const key = "accounts";
const encode = text => new TextEncoder().encode(text);
const auth = () => probeAuth({readHanded:() => [], indexedDB});

// A worker can run this test against a platform refusing the strict option or
// silently ignoring it. Neither case may issue a request or retry at default durability.
async function refuseStrict(calls, ignore) {
  const proto = IDBDatabase.prototype;
  const { transaction } = proto;
  const events = [];
  proto.transaction = function (name, mode, options) {
    events.push(options?.durability);
    if (!ignore) throw new TypeError("strict refused");
    const tx = transaction.call(this, name, mode);
    tx.addEventListener("abort", () => events.push("abort"));
    tx.objectStore = () => { events.push("request"); throw new Error("issued a request") };
    return tx;
  };
  try {
    for (const call of calls) events.push(await call());
    check(events.join() === Array(calls.length).fill(ignore ? "strict,abort,-1" : "strict,-1").join(), "strict downgrade " + events);
    return events;
  } finally { proto.transaction = transaction }
}

function alloc(mem, text) {
  const b = encode(text), len = BigInt(b.length), p = mem.alloc(len);
  mem.view(p, len).set(b);
  return [p, len];
}

async function storage(owner, store, old, {mem, memory, directoryApi: api}) {
  const path = alloc(mem, dir), databases = alloc(mem, dir + "/databases"), bytes = alloc(mem, "[]");
  const read = () => api.pion_core_accounts_read(...path);
  const sync = () => api.pion_core_accounts_sync_dir(...path);
  const write = () => api.pion_core_accounts_write_atomic(...path, ...bytes);
  const remove = () => api.pion_core_accounts_remove_atomic(...path);
  const oldRead = () => run(old.storageGet(key));
  const report = {};
  async function noAccess(calls = [sync, read, write, remove]) {
    const factory = IDBFactory.prototype, db = IDBDatabase.prototype;
    const { open } = factory, { transaction } = db;
    let attempted = 0;
    try {
      factory.open = db.transaction = () => { attempted++; throw new Error("unexpected access") };
      for (const call of calls) check(await call() === -1, "unexpected account success");
      check(!attempted, "IDB touched without ownership or outside the root");
    } finally { factory.open = open; db.transaction = transaction }
  }
  try {
    await noAccess();
    await owner.run(async held => {
      const ticket = api.pion_core_dir_owner_lock_acquire(...path);
      check(held && ticket > 0n && api.pion_core_dir_owner_lock_acquire(...path) === 0n, "directory owner");
      await noAccess([() => api.pion_core_accounts_sync_dir(...databases)]);
      report.databases = "refused";
      check(await sync() === 0 && await read() === 0 && await oldRead() === null, "absent");
      check(await auth() === "signed-out", "missing accounts probe");
      for (const [text, expected] of [["", "unknown"], ["{", "unknown"], ["{}", "unknown"], ["[{}]", "unknown"], ["[]", "signed-out"]]) {
        await run(old.storageSet(key, encode(text)));
        const result = read();
        memory.grow(1);
        check(await result === 1, "existing record treated as absent");
        const raw = mem.view(api.pion_core_accounts_data(), api.pion_core_accounts_len());
        check(String(raw) === String(encode(text)), "changed bytes");
        const state = await auth();
        check(state === expected, "wrong Web probe");
        (report.states ??= []).push([text, state]);
      }
      const writeResult = write();
      mem.view(...bytes).fill(0);
      memory.grow(1);
      check(await writeResult === 0 && String(await oldRead()) === String(encode("[]")), "borrowed write");
      check(await api.pion_core_accounts_write_atomic(...path, 0n, 1n) === -1, "null write");
      check(await api.pion_core_accounts_write_atomic(...path, bytes[0], 16777217n) === -1, "oversized write");
      report.refused = await refuseStrict([sync, write, remove], false);
      report.ignored = await refuseStrict([sync, write, remove], true);
      check(String(await oldRead()) === String(encode("[]")), "strict refusal replaced bytes");
      for (const [operation, call] of [["getKey",sync], ["get",read], ["put",write], ["delete",remove]]) {
        const events = [];
        const proto = IDBObjectStore.prototype, original = proto[operation];
        proto[operation] = function (...args) {
          const req = original.apply(this, args);
          if (args.at(-1) === key) {
            const tx = this.transaction;
            events.push(tx.mode, tx.durability);
            req.onsuccess = () => { events.push("success"); tx.abort() };
            tx.addEventListener("abort", () => events.push("abort"));
          }
          return req;
        };
        try { events.push(await call()) } finally { proto[operation] = original }
        check(events.slice(-3).join() === "success,abort,-1" && events.length === 5, "unconfirmed " + operation);
        if (operation !== "get") check(events[0] === "readwrite" && events[1] === "strict", "not strict");
        check(String(await oldRead()) === String(encode("[]")), "abort replaced bytes");
        report[operation] = events;
      }
      check(api.pion_core_accounts_data() === 0n && api.pion_core_accounts_len() === 0n, "stale read");
      check(await remove() === 0 && await remove() === 0 && await oldRead() === null, "delete");
      api.pion_core_dir_owner_lock_release(ticket);
      await noAccess();
    });
    await store.close();
    await noAccess();
    return report;
  } finally {
    for (const [ptr] of [path,databases,bytes]) mem.free(ptr);
    await store.close();
  }
}

// Every case gets a new browser context. Compare the byte-level ABI, Web probe and
// real startup separately. An unreadable list must not invalidate a remembered owner.
async function startup(module, createPionRuntime, owner, store, old, text) {
  const { default: init } = await import("/sqlite.mjs");
  const meter = new SqlMeter();
  const make = memoryDatabase(await init(), meter);
  const reports = [];
  const ws = "01AAAAAAAAAAAAAAAAAAAAAAAA";
  const choice = encode(JSON.stringify({probe:17, workspaceOwners:{[ws]:"fixture-owner"}}));
  const before = await navigator.locks.request(CORE_LOCK, async () => {
    check(await run(old.storageGet(key)) === null, "expected a fresh context");
    if (text !== null) await run(old.storageSet(key, encode(text)));
    await run(old.storageSet("device/choice", choice));
    return auth();
  });
  const core = await instance(module, createPionRuntime, make,
    dir, store, reports, meter, owner, true);
  await core.session(() => core.sync(93));
  const {starts:[step], missing, failures, writes, counts} = reports[0];
  check(!missing.length && !failures.length, "unexpected call");
  check(step.accounts[0].join() === "sync_dir,0" && step.accounts[1].join() === "read," + Number(text !== null),
    "wrong account status");
  return navigator.locks.request(CORE_LOCK, async () => {
    const raw = await run(old.storageGet(key));
    const after = await run(old.storageGet("device/choice"));
    const doc = JSON.parse(new TextDecoder().decode(after));
    const unchanged = text === null ? raw === null : String(raw) === String(encode(text));
    check(unchanged && doc.probe === 17 && before === await auth(), "changed original record");
    return {before, unchanged, counts, started:step.started, accounts:step.accounts,
      choiceCommits:step.idb.choiceCommits, choiceWrites:writes.filter(k => k === "device/choice").length,
      choiceUnchanged:String(after) === String(choice), ownerKept:doc.workspaceOwners?.[ws] === "fixture-owner",
      ownerCount:Object.keys(doc.workspaceOwners ?? {}).length, warnings:counts.pion_core_log_warn ?? 0,
      startMs:step.startMs, memory:step.memory, remaining:step.remaining};
  });
}

export async function verifyAccounts({file, text}, old) {
  const { createPionRuntime } = await import("/pion_wasm_rt.mjs");
  const module = await WebAssembly.compileStreaming(fetch(file));
  const owner = pionDirectory(dir, CORE_LOCK);
  const store = new WebStorage(t);
  if (text !== undefined) return startup(module, createPionRuntime, owner, store, old, text);
  const core = await instance(module, createPionRuntime, undefined, dir, store, [], undefined, owner, true);
  return storage(owner, store, old, core);
}

// Queue a real stop from inside the strict root barrier, while the Wasm
// startup is suspended. Even on abort, release follows the terminal event.
export async function stopOnBarrier(core, abort, report) {
  const events = [];
  const proto = IDBObjectStore.prototype;
  const { getKey } = proto;
  let stopping;
  try {
    await core.interrupted(async (runtime, _mem, _shell, start) => {
      proto.getKey = function (k) {
        const request = getKey.call(this, k);
        if (k !== key || stopping) return request;
        const tx = this.transaction;
        check(tx.durability === "strict" && tx.mode === "readwrite", "unexpected barrier");
        events.push("stop.request");
        stopping = runtime.stop().then(() => events.push("stop.return"));
        request.addEventListener("success", () => {
          events.push("request.success");
          if (abort) tx.abort();
        });
        tx.addEventListener("complete", () => events.push("tx.complete"));
        tx.addEventListener("abort", () => events.push("tx.abort"));
        return request;
      };
      await start();
      await stopping;
    }, events);
    events.push("lock.request.resolved");
    const accounts = report.starts[0].accounts;
    check(accounts[0].join() === "sync_dir," + (abort ? -1 : 0), "barrier status");
    check(events.join() === ["stop.request","request.success",abort ? "tx.abort" : "tx.complete",
      "started","stop.return","store.close","owner.callback.exit","lock.request.resolved"].join(), "early stop " + events);
    return {events, accounts, counts:report.counts};
  } finally { proto.getKey = getKey }
}

// Two different byte representations of the same empty list. The signed-out
// core reads but never writes accounts, so exercise its bound writer explicitly.
const original = "[ ]";
const replacement = "[\n" + " ".repeat(8192) + "]";

export async function legacyAccounts(host, seed) {
  if (seed) await run(host.storageSet(key, encode(original)));
  const raw = await run(host.storageGet(key));
  const matches = text => {
    const bytes = encode(text);
    return raw?.length === bytes.length && raw.every((b, i) => b === bytes[i]);
  };
  if (matches(original)) return "original";
  check(!seed && matches(replacement), "partial or missing accounts");
  return "replacement";
}

export async function writeAccounts({mem, directoryApi}, mode) {
  const path = alloc(mem, dir), bytes = alloc(mem, replacement);
  const events = [];
  const proto = IDBObjectStore.prototype;
  const { put } = proto;
  proto.put = function (value, k) {
    const request = put.call(this, value, k);
    if (k === key) {
      const tx = this.transaction;
      events.push(tx.durability, "issued");
      if (mode === "inflight") {
        // Close in this turn, with the request pending. Do not infer whether
        // the browser's storage process will finish committing it.
        postMessage({events, pending:request.readyState === "pending"});
        self.close();
      }
      request.addEventListener("success", () => events.push("success"));
      tx.addEventListener("complete", () => events.push("complete"));
    }
    return request;
  };
  try {
    const status = await directoryApi.pion_core_accounts_write_atomic(...path, ...bytes);
    events.push(status);
    check(events.join() === "strict,issued,success,complete,0", "early account acknowledgement");
    return { events };
  } finally {
    proto.put = put;
    mem.free(path[0]);
    mem.free(bytes[0]);
  }
}

export async function syncDatabases({mem, directoryApi}, path = dir + "/databases") {
  const bytes = alloc(mem, path);
  try { return await directoryApi.pion_core_accounts_sync_dir(...bytes) }
  finally { mem.free(bytes[0]) }
}
