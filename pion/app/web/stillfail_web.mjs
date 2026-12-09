// Boots the pure-Pion still.fail app (`pion/app/packages/stillfail_web`) in a page that has Invar's browser host
// (`host.js`, `globalThis.__mbhost`) and, when it is still.fail's own page (`web/src/mbui/core.ts`), the core
// (`globalThis.__mbcore`) and its carried files (`globalThis.__mbassets`).
import { createPionRuntime } from "./pion_wasm_rt_web.mjs";
import { attachHostBridge } from "./pion_host_bridge.mjs";
import { attachMbcoreBridge, carryAssets } from "./pion_mbcore_bridge.mjs";
import { createPdfProvider } from "./pdf_provider.mjs";

/// Instantiates `stillfail_web.wasm` (fetched beside this module, or `wasmBytes`) and runs its `main`.
export async function bootStillfail({ wasmUrl, wasmBytes, pdfWorkerUrl, pdfWasmUrl, beforeRun, perfHooks = {}, print = console.log, eprint = console.error } = {}) {
  const rt = createPionRuntime({ print, println: print, eprintln: eprint });
  const hostBridge = attachHostBridge(rt, perfHooks);
  attachMbcoreBridge(rt);
  if (typeof globalThis.Worker === "function" && globalThis.__mbhost && !globalThis.__mbhost.pdfProvider) {
    const search = wasmUrl ? new URL(wasmUrl, import.meta.url).search : "";
    globalThis.__mbhost.pdfProvider = createPdfProvider({
      workerUrl: pdfWorkerUrl ?? new URL("./pdf_worker.mjs" + search, import.meta.url),
      wasmUrl: pdfWasmUrl ?? new URL("./pdf-worker.wasm" + search, import.meta.url),
    });
  }
  let instance;
  if (wasmBytes) {
    instance = (await WebAssembly.instantiate(wasmBytes, rt.imports)).instance;
  } else {
    const url = wasmUrl ?? new URL("./stillfail_web.wasm", import.meta.url);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    try {
      instance = (await WebAssembly.instantiateStreaming(r.clone(), rt.imports)).instance;
    } catch {
      instance = (await WebAssembly.instantiate(await r.arrayBuffer(), rt.imports)).instance;
    }
  }
  rt.bindExports(instance.exports);
  if (typeof beforeRun === "function") await beforeRun();
  // (the files the page carries, once the app's handlers for them are there: as they arrive, between frames)
  const run = instance.exports.main ?? instance.exports._start;
  run(0, 0n);
  carryAssets();
  return { rt, instance, hostBridge };
}
