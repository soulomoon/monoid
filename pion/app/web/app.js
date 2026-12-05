// still.fail's page (web/src/mbui/core.ts) runs the app as a classic script beside the host's (`/mbui/app.js`): this
// one boots the pure-Pion build beside it (stillfail_web.mjs), named by the same build as this script's address.
(() => {
  const here = document.currentScript && document.currentScript.src ? document.currentScript.src : location.href;
  const at = new URL("stillfail_web.mjs", here);
  at.search = new URL(here).search;
  import(at.href)
    .then((m) => m.bootStillfail({ wasmUrl: new URL("stillfail_web.wasm" + at.search, here) }))
    .catch((e) => console.error("still.fail (Pion):", e));
})();
