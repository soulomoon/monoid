// Thin synchronous JS/Wasm wrapper for pion/rules (compiled to js/rules.wasm).
// Safe for Cloudflare Workers: module loading performs zero Math.random / crypto.getRandomValues calls;
// Wasm instantiation and runtime binding happen lazily on first call.
import { createPionRuntime } from "./pion_wasm_rt.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });
const HAS_BUFFER = typeof Buffer !== "undefined" && typeof Buffer.prototype.utf8Write === "function";
const EMPTY_ORIGINS = Object.freeze([]);

let preloadedWasm = null;
let inst = null;
let mem = null;
let cachedBuf = null;
let memU8 = null;
let memBuf = null;
let inStr = "";
let inLen = 0;
let inBytes = new Uint8Array(0);
let outStr = "";
let cbBytes = new Uint8Array(0);
let curCrypto = null;

function syncMem() {
  const buf = mem.buffer;
  if (buf !== cachedBuf) {
    cachedBuf = buf;
    memU8 = new Uint8Array(buf);
    memBuf = HAS_BUFFER ? Buffer.from(buf) : null;
  }
}

// A slot belongs to one instance. A finalizer may run after explicit release or initWasm,
// when the same number already belongs to another lock. Never retain the instance here.
let generation = 0;
function handleTable(free) {
  const slots = new WeakMap();
  function release(slot) {
    if (slot.generation !== generation || slot.released) return;
    slot.released = true;
    if (inst === null) return;
    try {
      inst.exports[free](slot.id);
    } catch {
      resetInstance();
    }
  }
  const registry = typeof FinalizationRegistry === "function" ? new FinalizationRegistry(release) : null;
  return {
    wrap(id) {
      const handle = {};
      const slot = { generation, id, released: false };
      slots.set(handle, slot);
      registry?.register(handle, slot, handle);
      return handle;
    },
    id(handle) {
      const slot = slots.get(handle);
      if (!slot || slot.generation !== generation || slot.released) throw new Error("Invalid or expired Pion rules handle");
      return slot.id;
    },
    release(handle) {
      const slot = slots.get(handle);
      if (!slot) return;
      registry?.unregister(handle);
      slots.delete(handle);
      release(slot);
    },
  };
}
const locks = handleTable("free_lock_handle");
const carried = handleTable("free_carried_handle");

export function releaseLockHandle(handle) {
  locks.release(handle);
}

/**
 * Optional for Cloudflare Workers / browsers: supply a pre-compiled WebAssembly.Module or Uint8Array
 * before the first rules call. Does not instantiate until first use.
 */
export function initWasm(wasmModuleOrBytes) {
  resetInstance();
  preloadedWasm = wasmModuleOrBytes;
}

/**
 * Eagerly read and compile `rules.wasm` in Node at startup so no synchronous `fs` I/O occurs
 * during live request handling on the station's main thread. Performs zero RNG calls.
 */
export function preloadWasm() {
  if (preloadedWasm === null) preloadedWasm = loadWasmModule();
}

/**
 * Diagnostic handle-table & linear-memory stats (does not instantiate Wasm if not yet loaded).
 */
export function wasmMemoryStats() {
  if (inst === null || mem === null) {
    return { initialized: false, memoryBytes: 0, lockTableLen: 0, lockLive: 0, carriedTableLen: 0, carriedLive: 0 };
  }
  return {
    initialized: true,
    memoryBytes: mem.buffer.byteLength,
    lockTableLen: inst.exports.lock_handle_table_len(),
    lockLive: inst.exports.lock_handle_live_count(),
    carriedTableLen: inst.exports.carried_handle_table_len(),
    carriedLive: inst.exports.carried_handle_live_count(),
  };
}

function readMemStr(ptr, len) {
  const n = Number(len);
  if (n <= 0) return "";
  syncMem();
  const p = Number(ptr);
  if (memBuf !== null) return memBuf.toString("utf8", p, p + n);
  return decoder.decode(memU8.subarray(p, p + n));
}

function loadWasmModule() {
  if (preloadedWasm instanceof WebAssembly.Module) return preloadedWasm;
  if (preloadedWasm instanceof Uint8Array || preloadedWasm instanceof ArrayBuffer) {
    preloadedWasm = new WebAssembly.Module(preloadedWasm);
    return preloadedWasm;
  }
  if (preloadedWasm === null && typeof process !== "undefined" && typeof process.getBuiltinModule === "function" && import.meta.url?.startsWith("file:")) {
    const fs = process.getBuiltinModule("node:fs");
    const url = process.getBuiltinModule("node:url");
    const paths = ["./rules.wasm", "./pion-rules/rules.wasm", "../pion/rules/js/rules.wasm"]
      .map((path) => url.fileURLToPath(new URL(path, import.meta.url)));
    for (const path of paths) {
      if (fs.existsSync(path)) {
        preloadedWasm = new WebAssembly.Module(fs.readFileSync(path));
        return preloadedWasm;
      }
    }
    throw new Error(`Cannot find the Pion rules Wasm module. Tried ${paths.join(", ")}`);
  }
  throw new Error("pion/rules/js/rules-wasm.mjs: call initWasm(moduleOrBytes) in non-Node environments");
}

function ensureInit() {
  if (inst !== null) return inst.exports;
  const rt = createPionRuntime();
  rt.imports.pion_rt.rules_in_len = () => inLen;
  rt.imports.pion_rt.rules_in_copy = (dst) => {
    if (inLen > 0) {
      syncMem();
      const d = Number(dst);
      if (memBuf !== null) {
        memBuf.utf8Write(inStr, d, inLen);
      } else {
        memU8.set(inBytes, d);
      }
    }
  };
  rt.imports.pion_rt.rules_out_set = (src, len) => {
    outStr = readMemStr(src, len);
  };
  rt.imports.pion_rt.rules_cb_copy = (dst) => {
    if (cbBytes.length > 0) {
      syncMem();
      memU8.set(cbBytes, Number(dst));
    }
  };
  rt.imports.pion_rt.rules_sha256_hex_into = (ptr, len, dst) => {
    const res = String(curCrypto.sha256Hex(readMemStr(ptr, len)));
    if (res.length === 64) {
      syncMem();
      const d = Number(dst);
      let ascii = true;
      for (let i = 0; i < 64; i++) {
        const c = res.charCodeAt(i);
        if (c >= 0x80) { ascii = false; break; }
        memU8[d + i] = c;
      }
      if (ascii) return 64;
    }
    cbBytes = encoder.encode(res);
    return -cbBytes.length - 1;
  };
  rt.imports.pion_rt.rules_sig_valid = (sp, sl, hp, hl, op, ol, rp, rl, pk) => {
    try {
      const sig = JSON.parse(readMemStr(sp, sl));
      const hash = readMemStr(hp, hl);
      const origins = Number(ol) <= 0 ? EMPTY_ORIGINS : JSON.parse(readMemStr(op, ol));
      const rpId = readMemStr(rp, rl);
      return curCrypto.sigValid(sig, hash, origins, rpId, pk !== 0) ? 1 : 0;
    } catch {
      return 0;
    }
  };
  rt.imports.pion_rt.rules_sig_valid_ed = (kp, kl, ap, al, sp, sl, hp, hl, op, ol, rp, rl, pk) => {
    try {
      const sig = {
        key: readMemStr(kp, kl),
        alg: readMemStr(ap, al),
        sig: readMemStr(sp, sl),
      };
      const hash = readMemStr(hp, hl);
      const origins = Number(ol) <= 0 ? EMPTY_ORIGINS : JSON.parse(readMemStr(op, ol));
      const rpId = readMemStr(rp, rl);
      return curCrypto.sigValid(sig, hash, origins, rpId, pk !== 0) ? 1 : 0;
    } catch {
      return 0;
    }
  };
  rt.imports.pion_rt.rules_valid_key_id = (ptr, len) => {
    try {
      return curCrypto.validKeyId(readMemStr(ptr, len)) ? 1 : 0;
    } catch {
      return 0;
    }
  };
  rt.imports.pion_rt.rules_endpoint_proof = (wp, wl, bp, bl, ep, el, pp, pl) => {
    try {
      return curCrypto.endpointProof(
        readMemStr(wp, wl),
        readMemStr(bp, bl),
        readMemStr(ep, el),
        readMemStr(pp, pl),
      ) ? 1 : 0;
    } catch {
      return 0;
    }
  };
  rt.imports.pion_rt.rules_tagged_sig_valid = (kp, kl, sp, sl, tp, tl, dp, dl) => {
    try {
      if (typeof curCrypto.taggedSigValid !== "function") return 0;
      return curCrypto.taggedSigValid(
        readMemStr(kp, kl),
        readMemStr(sp, sl),
        readMemStr(tp, tl),
        readMemStr(dp, dl),
      ) === true ? 1 : 0;
    } catch {
      return 0;
    }
  };
  rt.imports.pion_rt.rules_record_sig_valid = (sp, sl, tp, tl, xp, xl) => {
    try {
      const sig = JSON.parse(readMemStr(sp, sl));
      const tag = readMemStr(tp, tl);
      const text = readMemStr(xp, xl);
      return curCrypto.recordSigValid(sig, tag, text) ? 1 : 0;
    } catch {
      return 0;
    }
  };

  const mod = loadWasmModule();
  inst = new WebAssembly.Instance(mod, rt.imports);
  rt.bindExports(inst.exports);
  mem = inst.exports.memory;
  try {
    inst.exports.main(0, 0n);
  } catch (err) {
    resetInstance();
    throw err;
  }
  return inst.exports;
}

class NotLockValue extends Error {}

// Only values outside the lock format are a refusal. Propagate unexpected encoder failures.
function invalidValue(error) {
  if (error instanceof NotLockValue) return error.message;
  throw error;
}

const OBJ_PROTO = Object.prototype;
// Nesting limit of one value (an entry, a body, a record), counted from that value itself and never from
// the transport arrays and objects that carry it to Wasm, so every export accepts the same entries.
// `wasm_entry`'s `parse_in_json` keeps a looser 160 for the whole payload as a stack guard only.
const MAX_JSON_DEPTH = 128;

function resetInstance() {
  generation++;
  inst = null;
  mem = null;
  cachedBuf = null;
  memU8 = null;
  memBuf = null;
}

function isFastJsonSafe(v, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return false;
  if (v === null) return true;
  const t = typeof v;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(v);
  if (t !== "object") return false;
  if (Array.isArray(v)) {
    if (v.toJSON !== undefined) return false;
    for (let i = 0; i < v.length; i++) {
      if (!isFastJsonSafe(v[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== OBJ_PROTO && proto !== null) return false;
  if (v.toJSON !== undefined) return false;
  for (const k in v) {
    const val = v[k];
    if (val !== undefined && !isFastJsonSafe(val, depth + 1)) return false;
  }
  return true;
}

function encodeStrictSlow(v, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw new NotLockValue("nesting too deep");
  if (v === null) return "null";
  const t = typeof v;
  if (t === "boolean") return v ? "true" : "false";
  if (t === "number") {
    if (Number.isFinite(v)) return Object.is(v, -0) ? "0" : String(v);
    if (Number.isNaN(v)) return '{"$__pion_num__":"NaN"}';
    return v > 0 ? '{"$__pion_num__":"Inf"}' : '{"$__pion_num__":"-Inf"}';
  }
  if (t === "string") return JSON.stringify(v);
  if (Array.isArray(v)) {
    let out = "[";
    for (let i = 0; i < v.length; i++) {
      if (i > 0) out += ",";
      out += encodeStrictSlow(v[i], depth + 1);
    }
    return out + "]";
  }
  if (t === "object") {
    const keys = Object.keys(v);
    let out = "{";
    let first = true;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const val = v[k];
      if (val === undefined) continue;
      if (!first) out += ",";
      first = false;
      out += JSON.stringify(k) + ":" + encodeStrictSlow(val, depth + 1);
    }
    return out + "}";
  }
  throw new NotLockValue("not a lock value");
}

// Each item of `items` checked from depth 0, never the carrying array itself.
function itemsFastJsonSafe(items) {
  if (!Array.isArray(items) || items.toJSON !== undefined) return false;
  for (let i = 0; i < items.length; i++) {
    if (!isFastJsonSafe(items[i])) return false;
  }
  return true;
}

// Whether `v` nests no deeper than one value may, whatever else it holds (for payloads sent with JSON.stringify).
function depthOk(v, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return false;
  if (v === null || typeof v !== "object") return true;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (!depthOk(v[i], depth + 1)) return false;
    }
    return true;
  }
  for (const k in v) {
    if (!depthOk(v[k], depth + 1)) return false;
  }
  return true;
}

function encodeStrict(v) {
  if (isFastJsonSafe(v)) return JSON.stringify(v);
  return encodeStrictSlow(v);
}

function encodeRecord(v, nullNone = false) {
  if (v === undefined || (nullNone && v === null)) return null;
  try {
    return encodeStrict(v);
  } catch (e) {
    invalidValue(e);
    return null;
  }
}

function encodeEntries(entries) {
  if (itemsFastJsonSafe(entries)) return JSON.stringify(entries);
  let out = "[";
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) out += ",";
    out += encodeStrict(entries[i]);
  }
  return out + "]";
}

function encodeChains(chains) {
  if (Array.isArray(chains)) {
    let fast = true;
    for (let i = 0; i < chains.length; i++) {
      const ch = chains[i];
      if (!itemsFastJsonSafe(ch)) {
        fast = false;
        break;
      }
    }
    if (fast) return JSON.stringify(chains);
  }
  let out = "[";
  for (let i = 0; i < chains.length; i++) {
    if (i > 0) out += ",";
    out += encodeEntries(chains[i]);
  }
  return out + "]";
}

function encodeBodies(bodies) {
  if (itemsFastJsonSafe(bodies)) return JSON.stringify(bodies);
  let out = "[";
  let first = true;
  for (let i = 0; i < bodies.length; i++) {
    let enc;
    try {
      enc = encodeStrict(bodies[i]);
    } catch (e) {
      invalidValue(e);
      continue;
    }
    if (!first) out += ",";
    first = false;
    out += enc;
  }
  return out + "]";
}

function encodeTexts(v) {
  if (!Array.isArray(v)) return "[]";
  let out = "[";
  let first = true;
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== "string") continue;
    if (!first) out += ",";
    first = false;
    out += JSON.stringify(v[i]);
  }
  return out + "]";
}

function encodeLockView(lock) {
  const members = [];
  for (const [sub, val] of lock.members) {
    const role = typeof val === "string"
      ? val
      : (val && typeof val === "object" && typeof val.role === "string" ? val.role : "member");
    members.push([sub, role]);
  }
  const devices = [];
  for (const [id, d] of lock.devices) {
    const item = { sub: d.sub, kind: d.kind, own: d.own === true };
    if (typeof d.sign_key === "string") item.sign_key = d.sign_key;
    devices.push([id, item]);
  }
  const signKeys = [];
  for (const [id, had] of lock.signKeys) {
    signKeys.push([id, Array.from(had)]);
  }
  const extraDevices = [];
  if (Array.isArray(lock.extraDevices)) {
    for (const row of lock.extraDevices) {
      const d = row?.device;
      if (!d || typeof d.id !== "string") continue;
      const item = { id: d.id, sub: d.sub, kind: d.kind, own: d.own === true };
      if (typeof d.sign_key === "string") item.sign_key = d.sign_key;
      extraDevices.push({ device: item, signKeys: Array.isArray(row.signKeys) ? Array.from(row.signKeys) : [] });
    }
  }
  return extraDevices.length > 0
    ? JSON.stringify({ ws: lock.ws, members, devices, signKeys, extraDevices })
    : JSON.stringify({ ws: lock.ws, members, devices, signKeys });
}

function setInput(payloadStr) {
  if (HAS_BUFFER) {
    inStr = payloadStr;
    inLen = Buffer.byteLength(payloadStr);
  } else {
    inBytes = encoder.encode(payloadStr);
    inLen = inBytes.length;
  }
}

function callStr(fnName, payloadStr, crypto = null, arg0 = undefined) {
  const exp = ensureInit();
  const prevCrypto = curCrypto;
  if (crypto !== null) curCrypto = crypto;
  try {
    setInput(payloadStr);
    outStr = "";
    if (arg0 === undefined) {
      exp[fnName]();
    } else {
      exp[fnName](arg0);
    }
    return outStr;
  } catch (err) {
    resetInstance();
    throw err;
  } finally {
    curCrypto = prevCrypto;
  }
}

function callJson(fnName, payloadStr, crypto = null, arg0 = undefined) {
  return JSON.parse(callStr(fnName, payloadStr, crypto, arg0));
}

function unwrapHeld(res) {
  if ("error" in res) return res;
  const out = { state: res.state, rules: locks.wrap(res.handle) };
  if ("on" in res) out.on = res.on;
  if ("root_in" in res) out.root_in = res.root_in;
  return out;
}

// ── Exported API (38 synchronous rules) ────────────────────────────────────────────────────────

export function canonical_of(v) {
  let enc;
  try {
    enc = encodeStrict(v);
  } catch (e) {
    return "!" + invalidValue(e);
  }
  return callStr("wasm_canonical_of", enc);
}

export function entry_text_of(v) {
  let enc;
  try {
    enc = encodeStrict(v);
  } catch (e) {
    return "!" + invalidValue(e);
  }
  return callStr("wasm_entry_text_of", enc);
}

export function lower_role(a, b) {
  return callStr("wasm_lower_role", JSON.stringify({ a, b }));
}

export function fold_js(entries, now, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"now":${typeof now === "number" ? encodeStrict(now) : "null"}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_fold", enc, crypto);
}

export function admit_js(entries, fold_now, queries, crypto) {
  let enc;
  try {
    const qs = [];
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      qs.push({
        sub: q.sub,
        endpoint: q.endpoint,
        base: typeof q.base === "string" ? q.base : null,
        proof: typeof q.proof === "string" ? q.proof : null,
        now: q.now,
      });
    }
    enc = `{"entries":${encodeEntries(entries)},"fold_now":${typeof fold_now === "number" ? encodeStrict(fold_now) : "null"},"queries":${JSON.stringify(qs)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_admit", enc, crypto);
}

export function genesis_js(entry, crypto) {
  let enc;
  try {
    enc = encodeStrict(entry);
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_genesis", enc, crypto));
}

export function apply_js(prev, entry, now, crypto) {
  let enc;
  try {
    enc = `{"entry":${encodeStrict(entry)},"now":${typeof now === "number" ? encodeStrict(now) : "null"}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_apply", enc, crypto, locks.id(prev)));
}

export function signer_js(s, key, now) {
  const enc = `{"key":${JSON.stringify(key)},"now":${typeof now === "number" ? encodeStrict(now) : "null"}}`;
  return callJson("wasm_signer", enc, null, locks.id(s));
}

export function admit_one_js(s, who, now, crypto) {
  const payload = JSON.stringify({
    who: {
      sub: who.sub,
      endpoint: who.endpoint,
      base: typeof who.base === "string" ? who.base : null,
      proof: typeof who.proof === "string" ? who.proof : null,
    },
    now,
  });
  return callJson("wasm_admit_one", payload, crypto, locks.id(s));
}

export function copied_js() {
  try {
    return Number(ensureInit().wasm_copied());
  } catch (err) {
    resetInstance();
    throw err;
  }
}

export function stepped_js() {
  try {
    return Number(ensureInit().wasm_stepped());
  } catch (err) {
    resetInstance();
    throw err;
  }
}

export function fold_held_js(entries, now, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"now":${typeof now === "number" ? encodeStrict(now) : "null"}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_fold_held", enc, crypto));
}

export function person_fold_js(entries, sub, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"sub":${JSON.stringify(sub)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_person_fold", enc, crypto);
}

export function admit_person_js(s, who, entries, crypto) {
  let enc;
  try {
    enc = `{"who":${JSON.stringify({
      sub: who.sub,
      endpoint: who.endpoint,
      base: typeof who.base === "string" ? who.base : null,
      proof: typeof who.proof === "string" ? who.proof : null,
    })},"entries":${encodeEntries(entries)}}`;
  } catch (e) {
    return { refusal: invalidValue(e) };
  }
  return callJson("wasm_admit_person", enc, crypto, locks.id(s));
}

export function cert_ok_js(lock, cert, ever, crypto) {
  const c = encodeRecord(cert, false);
  const payload = c === null
    ? `{"lock":${encodeLockView(lock)},"ever":${ever ? "true" : "false"}}`
    : `{"lock":${encodeLockView(lock)},"cert":${c},"ever":${ever ? "true" : "false"}}`;
  return callJson("wasm_cert_ok", payload, crypto);
}

export function vault_ok_js(lock, prev, next, copy, crypto) {
  const p = encodeRecord(prev, true);
  const n = encodeRecord(next, false) ?? "null";
  const payload = p === null
    ? `{"lock":${encodeLockView(lock)},"prev":null,"next":${n},"copy":${copy ? "true" : "false"}}`
    : `{"lock":${encodeLockView(lock)},"prev":${p},"next":${n},"copy":${copy ? "true" : "false"}}`;
  return callJson("wasm_vault_ok", payload, crypto);
}

export function item_ok_js(lock, vault, prev, next, copy, crypto) {
  const v = encodeRecord(vault, false) ?? "null";
  const p = encodeRecord(prev, true);
  const n = encodeRecord(next, false) ?? "null";
  const payload = p === null
    ? `{"lock":${encodeLockView(lock)},"vault":${v},"prev":null,"next":${n},"copy":${copy ? "true" : "false"}}`
    : `{"lock":${encodeLockView(lock)},"vault":${v},"prev":${p},"next":${n},"copy":${copy ? "true" : "false"}}`;
  return callJson("wasm_item_ok", payload, crypto);
}

export function browser_listing_ok_js(l) {
  return callJson("wasm_browser_listing_ok", JSON.stringify({ kind: l.kind, modes: l.modes, hosts: l.hosts }));
}

export function signer_of_js(lock, key) {
  return callJson("wasm_signer_of", `{"lock":${encodeLockView(lock)},"key":${JSON.stringify(key)}}`);
}

export function signers_of_js(lock, key) {
  return callJson("wasm_signers_of", `{"lock":${encodeLockView(lock)},"key":${JSON.stringify(key)}}`);
}

export function vault_supersedes_js(a, b) {
  let enc;
  try {
    enc = `{"a":${encodeStrict(a)},"b":${encodeStrict(b)}}`;
  } catch (e) {
    invalidValue(e);
    return false;
  }
  const exp = ensureInit();
  try {
    setInput(enc);
    return exp.wasm_vault_supersedes() !== 0;
  } catch (err) {
    resetInstance();
    throw err;
  }
}

export function item_supersedes_js(a, b) {
  let enc;
  try {
    enc = `{"a":${encodeStrict(a)},"b":${encodeStrict(b)}}`;
  } catch (e) {
    invalidValue(e);
    return false;
  }
  const exp = ensureInit();
  try {
    setInput(enc);
    return exp.wasm_item_supersedes() !== 0;
  } catch (err) {
    resetInstance();
    throw err;
  }
}

export function tie_of_js(parent, key, crypto) {
  return callStr("wasm_tie_of", JSON.stringify({ parent, key }), crypto);
}

export function fork_before_js(a, b) {
  return callJson("wasm_fork_before", JSON.stringify({
    a: { weight: a.weight, removal: a.removal === true, tie: a.tie, hash: a.hash },
    b: { weight: b.weight, removal: b.removal === true, tie: b.tie, hash: b.hash },
  }));
}

export function lock_chain_js(entries, genesis, votes, now, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"genesis":${JSON.stringify(genesis)},"votes":${JSON.stringify(votes)},"now":${typeof now === "number" ? encodeStrict(now) : "null"}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  const res = callJson("wasm_lock_chain", enc, crypto);
  if ("error" in res) return res;
  return { entries: res.at.map((i) => entries[i]), at: res.at, hashes: res.hashes, off: res.off };
}

export function person_chain_js(entries, genesis, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"genesis":${JSON.stringify(genesis)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  const res = callJson("wasm_person_chain", enc, crypto);
  if ("error" in res) return res;
  return { entries: res.at.map((i) => entries[i]), at: res.at, hashes: res.hashes, off: res.off };
}

export function roster_js(ws, root, chains, bodies, without, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"root":${JSON.stringify(root)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"without":${encodeTexts(without)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_roster", enc, crypto);
}

export function carried_js(chain, crypto) {
  let enc;
  try {
    enc = `{"chain":${encodeEntries(chain)}}`;
  } catch (e) {
    enc = JSON.stringify({ invalid: invalidValue(e) });
  }
  const exp = ensureInit();
  const prevCrypto = curCrypto;
  curCrypto = crypto;
  try {
    setInput(enc);
    const id = Number(exp.wasm_carried());
    return carried.wrap(id);
  } catch (err) {
    resetInstance();
    throw err;
  } finally {
    curCrypto = prevCrypto;
  }
}

export function roster_carried_js(ws, h, chains, bodies, without, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"without":${encodeTexts(without)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_roster_carried", enc, crypto, carried.id(h));
}

export function roster_moved_js(ws, chain, chains, bodies, without, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"chain":${encodeEntries(chain)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"without":${encodeTexts(without)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return callJson("wasm_roster_moved", enc, crypto);
}

export function state4_js(ws, root, chains, bodies, now, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"root":${JSON.stringify(root)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"now":${encodeStrict(now)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_state4", enc, crypto));
}

export function state4_carried_js(ws, h, chains, bodies, now, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"now":${encodeStrict(now)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_state4_carried", enc, crypto, carried.id(h)));
}

export function linear_js(s, entries, chains, now, crypto) {
  let enc;
  try {
    enc = `{"entries":${encodeEntries(entries)},"chains":${encodeChains(chains)},"now":${encodeStrict(now)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  const res = callJson("wasm_linear", enc, crypto, locks.id(s));
  if ("error" in res) return res;
  return { ...unwrapHeld(res), needs: res.needs, from: res.from, until: res.until };
}

export function state4_moved_js(ws, chain, chains, bodies, now, crypto) {
  let enc;
  try {
    enc = `{"ws":${JSON.stringify(ws)},"chain":${encodeEntries(chain)},"chains":${encodeChains(chains)},"bodies":${encodeBodies(bodies)},"now":${encodeStrict(now)}}`;
  } catch (e) {
    return { error: invalidValue(e) };
  }
  return unwrapHeld(callJson("wasm_state4_moved", enc, crypto));
}

export function bind_digest_js(ws, sub, log, moved, crypto) {
  if (!depthOk(ws) || !depthOk(sub) || !depthOk(log) || !depthOk(moved)) return null;
  return callJson("wasm_bind_digest", JSON.stringify({ ws, sub, log, moved }), crypto);
}

export function ws_tag_js(ws, genesis, crypto) {
  if (!depthOk(ws) || !depthOk(genesis)) return "";
  return callStr("wasm_ws_tag", JSON.stringify({ ws, genesis }), crypto);
}

export function body_hash_js(body, crypto) {
  let enc;
  try {
    enc = encodeStrict(body);
  } catch (e) {
    return "!" + invalidValue(e);
  }
  return callStr("wasm_body_hash", enc, crypto);
}

export function body_refusal_js(ws, body, commits, crypto) {
  let bodyEnc;
  try {
    bodyEnc = encodeStrict(body);
  } catch (e) {
    return `a body is {ws, kind, …, salt}: ${invalidValue(e)}`;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body) || body.ws !== ws) {
    return callJson("wasm_body_refusal", `{"ws":${JSON.stringify(ws)},"body":${bodyEnc},"commits":[]}`, crypto);
  }
  let cs = "[";
  let first = true;
  for (let i = 0; i < commits.length; i++) {
    const x = commits[i];
    const ch = x.chain;
    let chainEnc;
    if (itemsFastJsonSafe(ch)) {
      let s = "[";
      for (let j = 0; j < ch.length; j++) {
        if (j > 0) s += ",";
        const e = ch[j];
        if (e !== null && typeof e === "object" && !Array.isArray(e) && e.kind === "ws" && e.body !== null && typeof e.body === "object" && !Array.isArray(e.body)) {
          const t = typeof e.body.t === "string" ? JSON.stringify(e.body.t) : "null";
          const h = typeof e.body.h === "string" ? JSON.stringify(e.body.h) : "null";
          s += `{"kind":"ws","body":{"t":${t},"h":${h}}}`;
        } else {
          s += "{}";
        }
      }
      chainEnc = s + "]";
    } else {
      try {
        chainEnc = encodeEntries(ch);
      } catch (e) {
        invalidValue(e);
        continue;
      }
    }
    if (!first) cs += ",";
    first = false;
    cs += `{"genesis":${JSON.stringify(x.genesis)},"chain":${chainEnc}}`;
  }
  cs += "]";
  return callJson("wasm_body_refusal", `{"ws":${JSON.stringify(ws)},"body":${bodyEnc},"commits":${cs}}`, crypto);
}
