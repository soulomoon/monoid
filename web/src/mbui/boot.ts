// The mark mbui.html shows from its first paint while the app comes (`#boot`: its font, mbui's host and the app's
// script on their way), taken away once the app's first frame is on the canvas, so nothing of it is left to lay out or
// draw after. A load that fails, or that takes far longer than it should, says so under the mark with a way to load the
// page again, as an app on the home screen has no reload of its own.
import { productOf } from "../../../client/i18n/brand.ts";
import { bootText, langFor, type Lang } from "./gpu.ts";

/** How long a load may take before the page offers to load it again (index.html's splash waits as long). */
const WAIT_MS = 15_000;
let waiting = 0;

const boot = (): HTMLElement | null => document.getElementById("boot");

function lang(): Lang {
  let kept: string | null = null;
  try {
    kept = localStorage.getItem("stillfail.prefs");
  } catch {
    kept = null;
  }
  return langFor(navigator.language || "", kept);
}

/** Under the mark: what happened and 重新加载 (said once; a terminal failure upgrades a prior slow-load notice). */
function offerReload(failed: boolean): void {
  const b = boot();
  if (!b) return;
  const mark = b.querySelector<HTMLElement>(".mark");
  if (mark && mark.classList.contains("still")) {
    mark.style.transition = "";
    mark.style.opacity = "1";
  }
  const existing = b.querySelector(".again");
  if (existing) {
    if (failed) {
      const said = b.querySelector<HTMLElement>(".said");
      if (said) {
        const l = lang();
        const product = productOf(location.hostname).name;
        said.textContent = bootText(l, "web-boot.boot.failed", { product });
      }
      b.classList.add("stuck");
    }
    return;
  }
  const l = lang();
  // (the product this host is: monoid on monoid's, client/i18n/brand.ts)
  const product = productOf(location.hostname).name;
  const said = document.createElement("p");
  said.className = "said";
  said.textContent = failed ? bootText(l, "web-boot.boot.failed", { product }) : bootText(l, "web-boot.boot.slow");
  const again = document.createElement("button");
  again.type = "button";
  again.className = "again";
  again.textContent = bootText(l, "web-boot.boot.reload");
  again.onclick = () => location.reload();
  b.classList.add("stuck");
  b.append(said, again);
}

/** The load has begun: offered again once it has taken too long (timer: a deadline). */
export function bootWaits(): void {
  clearTimeout(waiting);
  waiting = window.setTimeout(() => offerReload(false), WAIT_MS);
}

/** What the app needs did not come (a script that did not load, one that threw as it ran). */
export function bootFailed(): void {
  clearTimeout(waiting);
  offerReload(true);
}

/** Out of sight while the page shows something in its place (handoff-page.ts), with no reload offered meanwhile; kept
 *  in the page to come back (bootShow) should the person go on to the app. */
export function bootHide(): void {
  clearTimeout(waiting);
  const b = boot();
  if (b) b.hidden = true;
}

/** Back in sight, as the app is loaded after all. */
export function bootShow(): void {
  const b = boot();
  if (b) b.hidden = false;
}

/** Taken away from the page at once (the guide put up in the app's place). */
export function bootGone(): void {
  clearTimeout(waiting);
  boot()?.remove();
}

/** The bare ground left (bootMarkOut) faded off what the app's first frame drew, so the app comes in from the ground
 *  rather than at a cut (the app's first screen has no way in of its own); at once where motion is reduced or the page
 *  is not shown. Then out of the page, whether or not the fade was seen. */
function groundOff(): void {
  clearTimeout(waiting);
  const b = boot();
  if (!b) return;
  if (document.documentElement.hasAttribute("data-reduced-motion") || document.visibilityState !== "visible") {
    b.remove();
    return;
  }
  b.classList.add("gone");
  // (mbui.html's #boot.gone: its fade's time)
  setTimeout(() => b.remove(), 160);
}

declare const __MBUI_VERSION__: string;

export function appFile(name: string): string {
  return `/mbui/${name}?b=${__MBUI_VERSION__}`;
}

/** Start downloads only after the gate selects the app. The ordinary loads handle any failures. */
export function preloadApp(doc = document): void {
  function hint(name: string, as?: "fetch" | "script"): void {
    const link = doc.createElement("link");
    link.rel = as ? "preload" : "modulepreload";
    if (as) link.as = as;
    if (as === "fetch") link.crossOrigin = "anonymous";
    link.href = appFile(name);
    doc.head.appendChild(link);
  }
  try {
    hint("stillfail_web.wasm", "fetch");
    hint("host.js", "script");
    hint("app.js", "script");
    hint("stillfail_web.mjs");
  } catch {
    // The browser can refuse resource hints.
  }
}

/** Read an optional app asset. Use the app's fallback if the fetch or the body read fails. */
export async function fetchOptionalAsset(url: string): Promise<Uint8Array | null> {
  try {
    const response = await fetch(url);
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** The mark faded out on the bare ground before the app runs, so it is never drawn over what the app draws: the app's
 *  first screen then comes in by its own fade from that same ground. At once where it was not seen yet (a load from
 *  the cache, still in its first 240 ms), where motion is reduced or where the page is not shown. */
export function bootMarkOut(): Promise<void> {
  clearTimeout(waiting);
  const mark = boot()?.querySelector<HTMLElement>(".mark");
  if (!mark) return Promise.resolve();
  const seen = Number.parseFloat(getComputedStyle(mark).opacity) || 0;
  // (from where it is: its way in, and the light over it, stopped there)
  mark.style.animation = "none";
  mark.style.opacity = String(seen);
  mark.classList.add("still");
  if (seen <= 0.02 || document.documentElement.hasAttribute("data-reduced-motion") || document.visibilityState !== "visible") {
    mark.style.opacity = "0";
    return Promise.resolve();
  }
  return new Promise((done) => {
    let over = 0;
    const end = () => {
      clearTimeout(over);
      mark.removeEventListener("transitionend", end);
      done();
    };
    mark.addEventListener("transitionend", end);
    // (timer: a deadline, should the browser tell no end: a page hidden meanwhile)
    over = window.setTimeout(end, 160);
    void mark.offsetWidth;
    mark.style.transition = "opacity 100ms ease-out";
    mark.style.opacity = "0";
  });
}

interface Presents {
  present(...args: unknown[]): unknown;
  setOnFirstPresented?(callback: () => void): void;
}

/** The host can defer a frame while shaders compile. Wait for it to draw, then lift the ground on the next frame.
 *  Older hosts draw synchronously, so their first successful call to present still marks the first frame. */
export function bootGoesWithFirstFrame(host: Presents | undefined, onPresented?: () => void): void {
  let drawn = false;
  const firstFrame = () => {
    if (drawn) return;
    drawn = true;
    onPresented?.();
    requestAnimationFrame(groundOff);
  };
  if (typeof host?.setOnFirstPresented === "function") {
    host.setOnFirstPresented(firstFrame);
    return;
  }
  if (!host || typeof host.present !== "function") {
    bootGone();
    return;
  }
  const present = host.present;
  host.present = function (this: unknown, ...args: unknown[]) {
    const result = present.apply(this, args);
    host.present = present;
    firstFrame();
    return result;
  };
}
