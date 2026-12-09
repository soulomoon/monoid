// Lazy H.pdfProvider implementation for still.fail Web (`invar/web/host.js`).
// Zero workers and zero `.wasm` fetches occur at boot. On first PDF open, `pdf-worker.wasm` is
// compiled once (shared WebAssembly.Module) and each open document gets its own dedicated Worker
// that is terminated on close() so Wasm linear memory is returned immediately.

const ABI_VERSION = 1;
const MAX_OPEN_DOCS = 4;

/**
 * @param {{ workerUrl: string | URL, wasmUrl: string | URL }} opts
 */
export function createPdfProvider({ workerUrl, wasmUrl }) {
  const workerHref = String(workerUrl);
  const wasmHref = String(wasmUrl);
  /** @type {Promise<WebAssembly.Module> | null} */
  let modulePromise = null;
  let openDocs = 0;

  function loadModule() {
    if (modulePromise) return modulePromise;
    const p = (async () => {
      const resp = await fetch(wasmHref);
      if (!resp.ok) throw new Error(`pdf-worker.wasm HTTP ${resp.status}`);
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) throw new Error("pdf-worker.wasm returned HTML (missing asset)");
      try {
        return await WebAssembly.compileStreaming(resp.clone());
      } catch {
        return await WebAssembly.compile(await resp.arrayBuffer());
      }
    })();
    p.catch(() => {
      // Never cache transient network / 404 / deploy failures so retries start fresh.
      if (modulePromise === p) modulePromise = null;
    });
    modulePromise = p;
    return p;
  }

  function makeSession(mod) {
    const worker = new Worker(workerHref, { type: "module" });
    const pending = new Map();
    let nextReq = 0;
    let dead = false;

    const failAll = (reason) => {
      if (dead) return;
      dead = true;
      const err = reason instanceof Error ? reason : new Error(String(reason || "pdf worker failed"));
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      try {
        worker.terminate();
      } catch {}
    };

    worker.addEventListener("message", (ev) => {
      const data = ev.data;
      if (!data || typeof data !== "object") return;
      const slot = pending.get(data.id);
      if (!slot) return;
      pending.delete(data.id);
      if (data.ok) slot.resolve(data);
      else slot.reject(new Error(data.error || "pdf worker error"));
    });
    worker.addEventListener("error", (ev) => {
      failAll(ev && ev.message ? ev.message : "pdf worker error");
    });
    worker.addEventListener("messageerror", () => {
      failAll("pdf worker messageerror");
    });

    worker.postMessage({ type: "init", module: mod, wasmUrl: wasmHref, abiVersion: ABI_VERSION });

    return {
      call(msg, transfer = []) {
        if (dead) return Promise.reject(new Error("pdf worker closed"));
        const id = ++nextReq;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          try {
            worker.postMessage({ ...msg, id }, transfer);
          } catch (err) {
            pending.delete(id);
            reject(err);
          }
        });
      },
      terminate() {
        failAll("pdf closed");
      },
    };
  }

  return {
    async open(bytes, opts) {
      const signal = opts && opts.signal;
      if (signal && signal.aborted) {
        throw new Error("pdf open aborted");
      }
      if (openDocs >= MAX_OPEN_DOCS) {
        throw new Error(`too many open PDF documents (max ${MAX_OPEN_DOCS})`);
      }
      const mod = await loadModule();
      if (signal && signal.aborted) {
        throw new Error("pdf open aborted");
      }
      const session = makeSession(mod);
      openDocs++;
      const onAbort = () => session.terminate();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      try {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const transfer = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? [u8.buffer] : [];
        const res = await session.call({ type: "open", bytes: u8 }, transfer);
        if (signal && signal.aborted) {
          throw new Error("pdf open aborted");
        }
        return { handle: session, pages: res.pages, sizes: res.sizes };
      } catch (err) {
        openDocs = Math.max(0, openDocs - 1);
        session.terminate();
        throw err;
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    },
    async render(session, page, maxPx) {
      const res = await session.call({ type: "render", page, maxPx });
      return { w: res.w, h: res.h, ow: res.ow, oh: res.oh, rgba: res.rgba };
    },
    close(session) {
      if (!session) return;
      openDocs = Math.max(0, openDocs - 1);
      session.terminate();
    },
  };
}
