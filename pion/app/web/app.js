// still.fail's page (web/src/mbui/core.ts) runs the app as a classic script beside the host's (`/mbui/app.js`): this
// one boots the pure-Pion build beside it (stillfail_web.mjs), named by the same build as this script's address.
(() => {
  const here = document.currentScript && document.currentScript.src ? document.currentScript.src : location.href;
  const at = new URL("stillfail_web.mjs", here);
  at.search = new URL(here).search;
  const beforeRun = typeof globalThis.__mbBeforeRun === "function" ? globalThis.__mbBeforeRun : undefined;
  const booted = import(at.href).then((m) =>
    m.bootStillfail({
      wasmUrl: new URL("stillfail_web.wasm" + at.search, here),
      pdfWorkerUrl: new URL("pdf_worker.mjs" + at.search, here),
      pdfWasmUrl: new URL("pdf-worker.wasm" + at.search, here),
      beforeRun,
    }),
  );
  if (typeof globalThis.__mbappBoot === "function") {
    globalThis.__mbappBoot(booted);
  } else {
    booted.catch((e) => console.error("still.fail (Pion):", e));
  }
})();
