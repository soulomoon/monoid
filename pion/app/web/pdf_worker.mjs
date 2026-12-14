// Dedicated same-origin Web Worker for one PDF document backed by `pdf-worker.wasm` (Folio).
// One worker owns one parsed PDF; closing the document terminates the worker so Wasm linear memory is reclaimed.
const OPCODE_OPEN = 1;
const OPCODE_RENDER = 2;

let exports = null;
let ready = null;

async function initWasm({ module, wasmUrl, abiVersion }) {
  let mod = module;
  if (!mod) {
    const resp = await fetch(wasmUrl);
    if (!resp.ok) throw new Error(`pdf-worker.wasm HTTP ${resp.status}`);
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) throw new Error("pdf-worker.wasm returned HTML (missing asset)");
    try {
      mod = await WebAssembly.compileStreaming(resp.clone());
    } catch {
      mod = await WebAssembly.compile(await resp.arrayBuffer());
    }
  }
  const inst = await WebAssembly.instantiate(mod, {});
  const exp = inst.exports;
  if (typeof exp.abi_version !== "function" || (exp.abi_version() >>> 0) !== (abiVersion >>> 0)) {
    throw new Error("pdf-worker.wasm ABI mismatch; reload the page");
  }
  exports = exp;
}

function callRpc(opcode, payload) {
  const total = 1 + payload.byteLength;
  const inPtr = exports.prepare(total >>> 0) >>> 0;
  if (!inPtr) throw new Error("pdf worker rejected oversized request");
  const memIn = new Uint8Array(exports.memory.buffer, inPtr, total);
  memIn[0] = opcode;
  memIn.set(payload, 1);
  const outLen = exports.invoke() >>> 0;
  const outPtr = exports.output_ptr() >>> 0;
  const frame = new Uint8Array(exports.memory.buffer, outPtr, outLen);
  if (outLen < 1) throw new Error("empty pdf worker response");
  if (frame[0] !== 1) {
    const msg = new TextDecoder().decode(frame.subarray(1));
    throw new Error(msg || "pdf worker error");
  }
  return frame;
}

self.addEventListener("message", async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "init") {
    ready = initWasm(msg);
    ready.catch(() => {});
    return;
  }
  const id = msg.id;
  try {
    if (!ready) throw new Error("pdf worker not initialized");
    await ready;
    if (msg.type === "open") {
      const bytes = msg.bytes instanceof Uint8Array ? msg.bytes : new Uint8Array(msg.bytes || 0);
      const frame = callRpc(OPCODE_OPEN, bytes);
      if (frame.byteLength < 5) throw new Error("truncated pdf open response");
      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const pages = dv.getUint32(1, true);
      if (frame.byteLength < 5 + pages * 8) throw new Error("truncated pdf page sizes");
      const sizes = new Float64Array(pages * 2);
      for (let i = 0; i < pages; i++) {
        sizes[i * 2] = dv.getFloat32(5 + i * 8, true);
        sizes[i * 2 + 1] = dv.getFloat32(5 + i * 8 + 4, true);
      }
      self.postMessage({ id, ok: true, pages, sizes }, [sizes.buffer]);
      return;
    }
    if (msg.type === "render") {
      const req = new Uint8Array(8);
      const rdv = new DataView(req.buffer);
      rdv.setUint32(0, msg.page >>> 0, true);
      rdv.setUint32(4, msg.maxPx >>> 0, true);
      const frame = callRpc(OPCODE_RENDER, req);
      if (frame.byteLength < 17) throw new Error("truncated pdf render response");
      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const w = dv.getUint32(1, true);
      const h = dv.getUint32(5, true);
      const ow = dv.getFloat32(9, true);
      const oh = dv.getFloat32(13, true);
      const expected = w * h * 4;
      if (frame.byteLength < 17 + expected) throw new Error("truncated pdf rgba payload");
      const rgba = frame.slice(17, 17 + expected);
      self.postMessage({ id, ok: true, w, h, ow, oh, rgba }, [rgba.buffer]);
      return;
    }
    throw new Error(`unknown pdf worker command: ${msg.type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
