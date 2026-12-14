// What the page does as it loads, decided before anything of the app is fetched (start.ts): the app's script, its
// host, its font and its core's worker (SQLite's and iroh's wasm) are megabytes, fetched only where the app is what
// the person gets. In order:
//
// 0. A referral code is taken off the address and kept (referral.ts), before anything else reads the address.
// 1. A link this browser's person chose to open in the desktop app (link-handoff.ts `desktopUrl`) is handed over at
//    once: no sign-in, no WebGL 2 asked, nothing of the app fetched (start.ts shows handoff-page.ts in its place).
//    `web=1` is taken off the address and the link stays in the browser (`saveStay`).
// 2. Whether anyone is signed in here (auth-probe.ts, read only): signed out, a link the desktop app could open is
//    offered there or signed into on the web (handoff-page.ts); anywhere else the sign-in page, at once, where the
//    browser can draw the app (else the guide to WebGL 2, gpu-page.ts, rather than a sign-in that comes back to it).
//    Signed in, or not known (it fails open), the app; the guide where there is no WebGL 2. A browser a test drives
//    (`webdriver`) and the extension's share popup go to the app as they always did.
//
// The page goes to the desktop app's URL scheme by itself only where its person chose so (web/AGENTS.md).
// Kept free of the DOM's globals (what it reads and does is handed in) so test/web-boot-gate.test.ts runs it in Node.
import { signInFrom } from "../login/return-to.ts";
import type { AuthProbeState } from "./auth-probe.ts";
import { LINK_OPENS_KEY, planLinkHandoff, STAY_IN_WEB_KEY } from "./link-handoff.ts";
import { isNumbered } from "./page-history.ts";
import { type KeptIn, taken } from "./referral.ts";

/** The page's address, as `location` has it. */
export interface Where {
  readonly href: string;
  readonly hostname: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

/** What the gate reads and does, the page's (start.ts) or a test's. */
export interface BootPorts {
  readonly where: Where;
  /** Puts `url` (a path, query and fragment) in the address bar in place of the address now (no new entry). */
  replace(url: string): void;
  /** This browser's localStorage, null where it is refused. */
  readonly local: KeptIn | null;
  /** This tab's sessionStorage, null where it is refused. */
  readonly session: KeptIn | null;
  /** The route chosen to stay in the browser on during this load (`stayedRoute`), where the tab's storage refused it. */
  readonly stayed?: string | null | undefined;
  readonly beta: boolean;
  readonly webdriver: boolean;
  readonly userAgent: string;
  /** history.state as the page loads, and the navigation's type (`navigate`, `reload`, `back_forward`). */
  readonly historyState: unknown;
  readonly navType: string | undefined;
  readonly now: number;
  probeAuth(): Promise<AuthProbeState>;
  hasWasmJspi(): boolean;
  hasWebgl2(): boolean;
}

export type BootAction =
  /** The link handed to the desktop app (the page says so, with a way back to the web). */
  | { readonly kind: "handoff"; readonly desktopUrl: string; readonly routeKey: string; readonly where: Where }
  /** Signed out, a link the desktop app could open: offered there, or signing in on the web. */
  | { readonly kind: "offer-signed-out"; readonly offerUrl: string; readonly routeKey: string; readonly where: Where }
  /** Signed out: the sign-in page, which comes back to this address whole. */
  | { readonly kind: "login"; readonly loginUrl: string }
  /** No WebAssembly JSPI: how to update the browser or use the desktop app. */
  | { readonly kind: "jspi-guide" }
  /** No WebGL 2: how to turn it on. */
  | { readonly kind: "gpu-guide" }
  | { readonly kind: "boot-app" };

/** The route this page's person chose to stay in the browser on (`STAY_IN_WEB_KEY`), kept in memory too: where the
 *  tab's sessionStorage refuses it, core.ts still knows not to hand the link over or offer it again. */
let stayRoute: string | null = null;

/** The route chosen to stay in the browser on during this page's load (null where none). */
export const stayedRoute = (): string | null => stayRoute;

/** Whether the page was loaded again, come back to, or is at an entry the app numbered (page-history.ts): no link just
 *  opened. */
export function isPageRevisit(historyState: unknown, navType: string | undefined): boolean {
  return isNumbered(historyState) || (navType !== undefined && navType !== "navigate");
}

/** Whether the address is the browser extension's share popup (share.ts): it signs in its own way. */
export function isSharePopup(pathname: string, search: string): boolean {
  return pathname === "/share" && new URLSearchParams(search).get("popup") === "1";
}

const read = (storage: KeptIn | null, key: string): string | null => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};

/** `where` as it is once `url` (a path, query and fragment) is in the address bar. */
function moved(where: Where, url: string): Where {
  try {
    const u = new URL(url, where.href);
    return { href: u.href, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash };
  } catch {
    return where;
  }
}

function replaced(p: BootPorts, where: Where, url: string): Where {
  try {
    p.replace(url);
  } catch {
    // Address replacement refused: the page goes on with the address it means.
  }
  return moved(where, url);
}

/** The route `where` names, as link-handoff.ts keys a stay: its path and query. */
export const routeOf = (where: Where): string => `${where.pathname}${where.search}`;

/** The person chose the browser for `routeKey`: kept for this tab (reloads, the sign-in's way back) and this load. */
export function stayInWeb(session: KeptIn | null, routeKey: string): void {
  stayRoute = routeKey;
  try {
    session?.setItem(STAY_IN_WEB_KEY, routeKey);
  } catch {
    // Storage refused: kept for this load alone.
  }
}

/** The person let go of handing links to the desktop app: this browser opens them itself from now on. */
export function forgetDesktop(local: KeptIn | null): void {
  try {
    local?.removeItem(LINK_OPENS_KEY);
  } catch {
    // Storage refused: nothing was kept to forget.
  }
}

/** Steps 0 and 1 (see the file's head): the address cleaned, and the desktop app's address where the link goes there
 *  or is offered. */
export function linkStep(p: BootPorts): { where: Where; routeKey: string; desktopUrl: string | null; offerUrl: string | null } {
  let where = p.where;
  const ref = taken(where, p.local, p.now);
  if (ref.replaceUrl !== null) where = replaced(p, where, ref.replaceUrl);
  const plan = planLinkHandoff({
    href: where.href,
    hostname: where.hostname,
    pathname: where.pathname,
    search: where.search,
    hash: where.hash,
    beta: p.beta,
    initial: true,
    webdriver: p.webdriver,
    userAgent: p.userAgent,
    // (chosen on this load, where it was: newer than what the tab kept, which a full storage may have kept from before)
    storedStay: p.stayed ?? read(p.session, STAY_IN_WEB_KEY),
    linkOpens: read(p.local, LINK_OPENS_KEY),
    revisit: isPageRevisit(p.historyState, p.navType),
  });
  if (plan.replaceUrl !== null) where = replaced(p, where, plan.replaceUrl);
  const routeKey = routeOf(where);
  if (plan.saveStay !== null) stayInWeb(p.session, plan.saveStay);
  return { where, routeKey, desktopUrl: plan.desktopUrl, offerUrl: plan.offerUrl };
}

/** The tab's workspace as the app keeps it for a link it was opened on (pion/app/web/pion_mbcore_bridge.mjs
 *  `tabWorkspaceForgetStale`, which the app's own sign-in page runs as it shows): what an earlier session kept is
 *  forgotten before the sign-in this page goes to in its place, the workspace a link opened the tab on kept for it. */
export const TAB_WORKSPACE_KEY = "stillfail.tabWorkspace";
export const TAB_WORKSPACE_LINK_KEY = "stillfail.tabWorkspaceLink";

export function forgetStaleTabWorkspace(session: KeptIn | null): void {
  try {
    const link = session?.getItem(TAB_WORKSPACE_LINK_KEY) ?? null;
    if (link === null || session?.getItem(TAB_WORKSPACE_KEY) !== link) {
      session?.removeItem(TAB_WORKSPACE_KEY);
      session?.removeItem(TAB_WORKSPACE_LINK_KEY);
    }
  } catch {
    // (storage refused: nothing kept to forget)
  }
}

/** Step 2 (see the file's head), at `where`: `offerUrl` the desktop app's address where it may be offered. */
export async function webStep(p: BootPorts, where: Where, offerUrl: string | null): Promise<BootAction> {
  const unsupported = (): BootAction | null => (!p.hasWasmJspi() ? { kind: "jspi-guide" } : !p.hasWebgl2() ? { kind: "gpu-guide" } : null);
  const app = (): BootAction => unsupported() ?? { kind: "boot-app" };
  if (p.webdriver || isSharePopup(where.pathname, where.search)) return app();
  const auth = await p.probeAuth();
  if (auth !== "signed-out") return app();
  forgetStaleTabWorkspace(p.session);
  if (offerUrl !== null) return { kind: "offer-signed-out", offerUrl, routeKey: routeOf(where), where };
  return unsupported() ?? { kind: "login", loginUrl: signInFrom(where) };
}

/** What the page does as it loads (see the file's head). */
export async function decideBootAction(p: BootPorts): Promise<BootAction> {
  const link = linkStep(p);
  if (link.desktopUrl !== null) return { kind: "handoff", desktopUrl: link.desktopUrl, routeKey: link.routeKey, where: link.where };
  return webStep(p, link.where, link.offerUrl);
}
