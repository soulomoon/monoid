// still.fail's core and carried files for the pure-Pion web app (`pion/app/packages/stillfail_web`), beside Invar's
// `web/pion_host_bridge.mjs`: the `pion_rt.mb_core_web_*` imports of `packages/core/src/wasm.pion` and the
// `pion_rt.mb_stillfail_web_*` imports of `packages/stillfail/src/platform_wasm.pion`, each the same as
// `apps/mbui/src/core/js.mbt` and `apps/mbui/src/stillfail/link_js.mbt` do on the MoonBit web build.
//
// The core is the page's `globalThis.__mbcore` (`web/src/mbui/core.ts`: `start`, `send(json, bytes|null)`, `stop`,
// `signIn`), whose answers it posts to the host's queue on the channel "core" (`globalThis.__mbhost.post`), which
// `host_web` takes between frames. A page without one (a headless run, Invar's own demo page) answers `start` false.
//
// The files the page fetched beside the app (`globalThis.__mbassets`, by name) are posted on `asset:<name>` with their
// bytes as each arrives (`carryAssets`), taken by `stillfail_web`.

/// The carried files `stillfail_web` takes (`asset:<name>`), as `web/src/mbui/core.ts` fetches them.
export const CARRIED = ["inter.woff2", "jetbrains_mono.ttf", "math_glyphs.gz", "share_400.gz", "share_600.gz"];

/// Where a tab keeps the workspace it shows (`sessionStorage`: this tab's alone, kept as it reloads, copied as it is
/// duplicated), apart from the prefs the site's tabs share through the one core.
export const TAB_WORKSPACE_KEY = "stillfail.tabWorkspace";

/// The workspace a link opened this tab on (`?workspace=`), kept beside it till the tab is signed in and shows one:
/// what its sign-in page keeps (tabWorkspaceForgetStale), where an earlier session's workspace is forgotten.
export const TAB_WORKSPACE_LINK_KEY = "stillfail.tabWorkspaceLink";

/// The address's query parameter a link opens a tab on a workspace by (`/mbui/?workspace=<id>`).
export const TAB_WORKSPACE_PARAM = "workspace";

/// The workspace this tab shows as it loads (sfbase's TabWorkspace `read`): the address's `?workspace=`, taken off the
/// address in place (history.replaceState: no entry added, the address clean again) and kept as the tab's own and as the
/// link's (kept through a sign-in, which comes back to the address without it), else what the tab kept, else "" (none:
/// the app follows the prefs till it knows the one it shows).
export function tabWorkspaceRead(page = globalThis) {
  const storage = tabStorage(page);
  const loc = page.location;
  if (loc && typeof loc.search === "string" && loc.search.length > 1) {
    const params = new URLSearchParams(loc.search);
    const given = params.get(TAB_WORKSPACE_PARAM);
    if (given !== null) {
      params.delete(TAB_WORKSPACE_PARAM);
      const rest = params.toString();
      try {
        page.history?.replaceState?.(page.history.state ?? null, "", `${loc.pathname}${rest ? "?" + rest : ""}${loc.hash ?? ""}`);
      } catch {
        // (an address the page may not set: the parameter stays, read again as the tab reloads)
      }
      if (given !== "") {
        try {
          storage?.setItem(TAB_WORKSPACE_KEY, given);
          storage?.setItem(TAB_WORKSPACE_LINK_KEY, given);
        } catch {
          // (storage refused: shown now, not kept)
        }
        return given;
      }
    }
  }
  try {
    return storage?.getItem(TAB_WORKSPACE_KEY) ?? "";
  } catch {
    return "";
  }
}

/// The workspace this tab shows signed in kept as its own (sfbase's TabWorkspace `write`), "" forgetting it (signed out
/// after being signed in); a link's either way taken.
export function tabWorkspaceWrite(ws, page = globalThis) {
  const storage = tabStorage(page);
  try {
    if (ws) storage?.setItem(TAB_WORKSPACE_KEY, ws);
    else storage?.removeItem(TAB_WORKSPACE_KEY);
    storage?.removeItem(TAB_WORKSPACE_LINK_KEY);
  } catch {
    // (storage refused: a private window's, full; the tab still shows it, its next load following the prefs)
  }
}

/// The tab's sign-in page shown before it was signed in (sfbase's TabWorkspace `forget_stale`): what an earlier session
/// kept forgotten, the workspace a link opened it on kept for the sign-in to come.
export function tabWorkspaceForgetStale(page = globalThis) {
  const storage = tabStorage(page);
  try {
    const link = storage?.getItem(TAB_WORKSPACE_LINK_KEY) ?? null;
    if (link === null || storage?.getItem(TAB_WORKSPACE_KEY) !== link) {
      storage?.removeItem(TAB_WORKSPACE_KEY);
      storage?.removeItem(TAB_WORKSPACE_LINK_KEY);
    }
  } catch {
    // (storage refused: nothing kept to forget)
  }
}

function tabStorage(page) {
  try {
    return page.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/// Adds the core's and the app's link imports to `rt.imports.pion_rt` (call before instantiating).
export function attachMbcoreBridge(rt) {
  const core = () => globalThis.__mbcore;
  const bytesAt = (ptr, len) => {
    const p = Number(ptr), n = Number(len);
    if (!p || n <= 0) return new Uint8Array(0);
    return new Uint8Array(rt.getMemory().buffer, p, n).slice();
  };
  const here = () => (typeof location !== "undefined" ? location : null);
  const bridge = {
    mb_core_web_start(dirPtr, dirLen, cloudPtr, cloudLen, beta) {
      const C = core();
      if (!C) return 0;
      return C.start(rt.readUtf8(dirPtr, dirLen), rt.readUtf8(cloudPtr, cloudLen), beta !== 0) ? 1 : 0;
    },
    mb_core_web_send(jsonPtr, jsonLen) {
      const C = core();
      if (C) C.send(rt.readUtf8(jsonPtr, jsonLen), null);
    },
    mb_core_web_send_bytes(jsonPtr, jsonLen, bytesPtr, bytesLen) {
      const C = core();
      if (C) C.send(rt.readUtf8(jsonPtr, jsonLen), bytesAt(bytesPtr, bytesLen));
    },
    mb_core_web_stop() {
      const C = core();
      if (C) C.stop();
    },
    mb_core_web_has_auth() {
      return core() ? 1 : 0;
    },
    mb_core_web_sign_in(urlPtr, urlLen) {
      const C = core();
      return C && C.signIn ? (C.signIn(rt.readUtf8(urlPtr, urlLen)) ? 1 : 0) : 0;
    },
    mb_core_web_auth_redirect() {
      const l = here();
      return rt.mkCStr(l ? l.origin + "/auth/callback" : "stillfail://auth/callback");
    },
    mb_core_web_auth_return_to() {
      const l = here();
      return rt.mkCStr(l ? l.pathname + l.search + (l.hash ?? "") : "/");
    },
    mb_stillfail_web_core_linked() {
      return core() ? 1 : 0;
    },
    mb_stillfail_web_tab_workspace() {
      return rt.mkCStr(tabWorkspaceRead());
    },
    mb_stillfail_web_tab_workspace_set(wsPtr, wsLen) {
      tabWorkspaceWrite(rt.readUtf8(wsPtr, wsLen));
    },
    mb_stillfail_web_tab_workspace_forget_stale() {
      tabWorkspaceForgetStale();
    },
    mb_stillfail_web_tell(wPtr, wLen, aPtr, aLen, bPtr, bLen, n, m) {
      const R = globalThis.__mbreports;
      if (!R) return 0;
      return R.tell(rt.readUtf8(wPtr, wLen), rt.readUtf8(aPtr, aLen), rt.readUtf8(bPtr, bLen), n, m) | 0;
    },
  };
  Object.assign(rt.imports.pion_rt, bridge);
  return bridge;
}

/// Hands the page's carried files to the app as each arrives: those already in `assets` now, the rest as the page
/// puts them there (`assets[name] = bytes`, `web/src/mbui/core.ts` fetchCarried), each posted once on `asset:<name>`.
export function carryAssets(assets = globalThis.__mbassets) {
  if (!assets) return;
  const give = (name, bytes) => {
    const H = globalThis.__mbhost;
    if (!H || !(bytes instanceof Uint8Array) || bytes.length === 0) return;
    H.post(`asset:${name}`, "{}", bytes);
  };
  for (const name of CARRIED) {
    if (Object.prototype.hasOwnProperty.call(assets, name)) {
      give(name, assets[name]);
      continue;
    }
    let held;
    Object.defineProperty(assets, name, {
      configurable: true,
      enumerable: true,
      get: () => held,
      set: (bytes) => {
        held = bytes;
        give(name, bytes);
      },
    });
  }
}
