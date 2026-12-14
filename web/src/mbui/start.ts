// mbui.html's script: what the page does is decided before anything of the app is fetched (boot-gate.ts: a link
// handed to the desktop app, the sign-in page for a browser nobody is signed in on, WebGL 2 asked: gpu.ts says why).
// Where the app is what the person gets, the app's host page (core.ts: its core's worker, mbui's host, the app) as ever;
// a link going to the desktop app, or offered there, says so in its place (handoff-page.ts); where WebGL 2 is not
// given, how to turn graphics acceleration on, in place of a white page (gpu-page.ts).
import { BETA } from "../channel.ts";
import { probeAuth } from "./auth-probe.ts";
import { bootFailed, bootGone, bootHide, bootShow, bootWaits, preloadApp } from "./boot.ts";
import { type BootAction, type BootPorts, decideBootAction, forgetDesktop, stayedRoute, stayInWeb, webStep, type Where } from "./boot-gate.ts";
import { hasWasmJspi, hasWebgl2 } from "./gpu.ts";
import { handoffTarget, LINK_OPENS_APP, LINK_OPENS_KEY } from "./link-handoff.ts";

const stored = (get: () => Storage): Storage | null => {
  try {
    return get();
  } catch {
    return null;
  }
};

const webgl2 = () => hasWebgl2(() => document.createElement("canvas"));
const jspi = () => hasWasmJspi();

/** The page as the gate reads it, now. */
function ports(): BootPorts {
  const navigation = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  return {
    where: { href: location.href, hostname: location.hostname, pathname: location.pathname, search: location.search, hash: location.hash },
    replace: (url) => history.replaceState(history.state, "", url),
    local: stored(() => localStorage),
    session: stored(() => sessionStorage),
    stayed: stayedRoute(),
    beta: BETA,
    webdriver: Boolean(navigator.webdriver),
    userAgent: navigator.userAgent,
    historyState: history.state as unknown,
    navType: navigation?.type,
    now: Date.now(),
    probeAuth: () => probeAuth(),
    hasWasmJspi: jspi,
    hasWebgl2: webgl2,
  };
}

function app(): void {
  bootShow();
  bootWaits();
  preloadApp();
  import("./core.ts").catch((e: unknown) => {
    console.error("still.fail:", e);
    bootFailed();
  });
}

/** The guide to WebGL 2 or browser JSPI support (fetched only when needed). */
function guide(kind: "gpu" | "jspi" = "gpu"): void {
  import("./gpu-page.ts").then(
    (page) => {
      if (kind === "jspi") page.showJspiGuide();
      else page.showGpuGuide();
      bootGone();
    },
    (e: unknown) => {
      console.error("still.fail:", e);
      bootShow();
      bootFailed();
    },
  );
}

const fallback = () => (!jspi() ? guide("jspi") : !webgl2() ? guide("gpu") : app());

type HandoffPage = typeof import("./handoff-page.ts");

/** The handoff page (fetched as it is wanted: most loads never show it), the mark out of sight meanwhile; `failed`
 *  where it did not come. */
function handoff(show: (page: HandoffPage) => void, failed: () => void): void {
  bootHide();
  import("./handoff-page.ts").then(show, (e: unknown) => {
    console.error("still.fail:", e);
    bootShow();
    failed();
  });
}

/** On in the browser from the handoff page at `where` (the address the gate cleaned), its route chosen to stay in the
 *  browser on: the app, or the sign-in page in its place (signed in in another tab meanwhile, the app). */
function onInBrowser(page: HandoffPage, where: Where, routeKey: string, forget: boolean): void {
  const p = ports();
  if (forget) forgetDesktop(p.local);
  stayInWeb(p.session, routeKey);
  // (the page gone at once: what comes next shows, and nothing is pressed twice)
  page.hideHandoff();
  bootShow();
  void webStep(p, where, null).then(act, fallback);
}

/** The link handed to the desktop app: said in the page, which can hand it again or go on in the browser. */
function opened(page: HandoffPage, desktopUrl: string, where: Where, routeKey: string, signedOut: boolean): void {
  page.showHandoff({ kind: "opened", signedOut, target: handoffTarget(where.pathname, where.search) }, {
    open: () => location.assign(desktopUrl),
    web: () => onInBrowser(page, where, routeKey, false),
    stay: () => onInBrowser(page, where, routeKey, true),
  });
}

function act(action: BootAction): void {
  switch (action.kind) {
    case "boot-app":
      return app();
    case "jspi-guide":
      return guide("jspi");
    case "gpu-guide":
      return guide("gpu");
    case "login":
      bootShow();
      location.replace(action.loginUrl);
      return;
    case "handoff":
      // (the page drawn before the desktop app is asked: nothing blank behind the browser's prompt, and the page's
      // script not left fetching as the address goes; handed over all the same where it did not come)
      return handoff(
        (page) => {
          opened(page, action.desktopUrl, action.where, action.routeKey, false);
          location.assign(action.desktopUrl);
        },
        () => location.assign(action.desktopUrl),
      );
    case "offer-signed-out":
      return handoff((page) => {
        page.showHandoff({ kind: "offer", target: handoffTarget(action.where.pathname, action.where.search) }, {
          open: () => {
            // (the offer taken, as the app's own is: later links go to the desktop app at once)
            try {
              localStorage.setItem(LINK_OPENS_KEY, LINK_OPENS_APP);
            } catch {
              // Storage refused: opened this once, not remembered.
            }
            opened(page, action.offerUrl, action.where, action.routeKey, true);
            location.assign(action.offerUrl);
          },
          web: () => onInBrowser(page, action.where, action.routeKey, false),
          stay: () => undefined,
        });
      }, fallback);
  }
}

// (what cannot be decided, the app: as before the gate)
decideBootAction(ports()).then(act, fallback);
