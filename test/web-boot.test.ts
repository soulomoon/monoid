// Web boot handoff (`pion/app/web/app.js`, `pion/app/web/stillfail_web.mjs`, `web/src/mbui/core.ts`):
// async Wasm module load/boot errors must reject to the host page's `bootFailed()` reload UI and must never
// let `core.ts` continue to register the Service Worker `stillfailShowing` handler on a dead page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const APP_JS = readFileSync(new URL("../pion/app/web/app.js", import.meta.url), "utf8");
const CORE_TS = readFileSync(new URL("../web/src/mbui/core.ts", import.meta.url), "utf8");

test("pion/app/web/app.js hands async bootStillfail promise and beforeRun hook to __mbappBoot and propagates rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail(opts) {
        globalThis.__capturedBootOpts = opts;
        if (typeof opts.beforeRun === "function") await opts.beforeRun();
        throw new Error("wasm fetch 503");
      }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href + "?b=test123";
    let received: Promise<unknown> | null = null;
    let beforeRan = false;
    const prevBoot = (globalThis as Record<string, unknown>).__mbappBoot;
    const prevBefore = (globalThis as Record<string, unknown>).__mbBeforeRun;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevCaptured = (globalThis as Record<string, unknown>).__capturedBootOpts;
    try {
      (globalThis as Record<string, unknown>).__mbappBoot = (p: Promise<unknown>) => { received = p; };
      (globalThis as Record<string, unknown>).__mbBeforeRun = async () => { beforeRan = true; };
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      assert.ok(received !== null, "__mbappBoot must receive the async boot promise synchronously");
      await assert.rejects(received!, /wasm fetch 503/);
      assert.equal(beforeRan, true, "beforeRun hook must be forwarded into bootStillfail");
      const opts = (globalThis as Record<string, unknown>).__capturedBootOpts as { wasmUrl: URL };
      assert.ok(opts.wasmUrl.href.endsWith("/stillfail_web.wasm?b=test123"), `unexpected wasmUrl: ${opts.wasmUrl.href}`);
    } finally {
      if (prevBoot === undefined) delete (globalThis as Record<string, unknown>).__mbappBoot;
      else (globalThis as Record<string, unknown>).__mbappBoot = prevBoot;
      if (prevBefore === undefined) delete (globalThis as Record<string, unknown>).__mbBeforeRun;
      else (globalThis as Record<string, unknown>).__mbBeforeRun = prevBefore;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevCaptured === undefined) delete (globalThis as Record<string, unknown>).__capturedBootOpts;
      else (globalThis as Record<string, unknown>).__capturedBootOpts = prevCaptured;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pion/app/web/app.js standalone mode catches boot failure without unhandled rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-web-boot-standalone-"));
  try {
    writeFileSync(
      join(dir, "stillfail_web.mjs"),
      `export async function bootStillfail() { throw new Error("standalone fail"); }\n`,
    );
    const scriptUrl = pathToFileURL(join(dir, "app.js")).href;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevErr = console.error;
    let resolveLogged: ((s: string) => void) | null = null;
    const sawLogged = new Promise<string>((r) => { resolveLogged = r; });
    try {
      (globalThis as Record<string, unknown>).document = { currentScript: { src: scriptUrl } };
      console.error = (...args: unknown[]) => {
        const line = args.map(String).join(" ");
        if (line.includes("still.fail (Pion):")) resolveLogged?.(line);
      };
      vm.runInThisContext(APP_JS, {
        filename: "pion/app/web/app.js",
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      const logged = await sawLogged;
      assert.match(logged, /still\.fail \(Pion\):.*standalone fail/);
    } finally {
      console.error = prevErr;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("web/src/mbui/core.ts gates Service Worker stillfailShowing on firstFrameDrawn after appBoot", () => {
  const bootAwaitIdx = CORE_TS.indexOf("await appBoot;");
  const swListenIdx = CORE_TS.indexOf("if (data?.stillfailShowing)");
  const frameGuardIdx = CORE_TS.indexOf("if (!firstFrameDrawn) return;");
  assert.ok(bootAwaitIdx > 0, "core.ts must await appBoot");
  assert.ok(frameGuardIdx > bootAwaitIdx && frameGuardIdx < swListenIdx, "SW listener must stay silent until firstFrameDrawn");
});

test("web/src/mbui/navigate.ts accepts only same-window same-origin stillfailNavigate and core.ts wires it + page origin", async () => {
  const { stillfailWindowNavigateTarget } = await import("../web/src/mbui/navigate.ts");
  const selfWin = {};
  const otherWin = {};
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://app.still.fail", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    "/o/w1/s1/c2",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: otherWin, origin: "https://app.still.fail", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    null,
    "messages from another window must be rejected",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://evil.example", data: { stillfailNavigate: "/o/w1/s1/c2" } }, selfWin, "https://app.still.fail"),
    null,
    "cross-origin messages must be rejected",
  );
  assert.equal(
    stillfailWindowNavigateTarget({ source: selfWin, origin: "https://app.still.fail", data: { stillfailNavigate: "" } }, selfWin, "https://app.still.fail"),
    null,
  );
  assert.ok(CORE_TS.includes('window.addEventListener("message"'), "core.ts must listen on window message for extension share-in");
  assert.ok(CORE_TS.includes("stillfailWindowNavigateTarget(event, window, location.origin)"), "core.ts must validate via stillfailWindowNavigateTarget");
  assert.ok(CORE_TS.includes('if (name === "stillfail.page.origin") return location.origin;'), "core.ts must expose stillfail.page.origin");
  assert.ok(CORE_TS.includes('if (name === "stillfail.page.beta") return BETA ? "1" : "";'), "core.ts must expose stillfail.page.beta");
});

test("web/src/mbui/boot.ts upgrades slow-load notice and restores mark opacity on terminal bootFailed()", async () => {
  const { bootWaits, bootFailed, bootMarkOut, bootGoesWithFirstFrame } = await import("../web/src/mbui/boot.ts");
  const classes = new Set<string>();
  const mark = { style: {} as Record<string, string>, classList: { contains: (k: string) => classes.has(k), add: (k: string) => { classes.add(k); } } };
  let deadline: (() => void) | null = null;
  const kids: { className?: string; textContent?: string; type?: string; onclick?: () => void }[] = [];
  const bootEl = {
    querySelector: (k: string) => (k === ".mark" ? mark : kids.find((e) => "." + e.className === k) ?? null),
    classList: { add() {} },
    append: (...x: typeof kids) => { kids.push(...x); },
  };
  const prevDoc = (globalThis as Record<string, unknown>).document;
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevCS = (globalThis as Record<string, unknown>).getComputedStyle;
  const prevLoc = (globalThis as Record<string, unknown>).location;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
  try {
    (globalThis as Record<string, unknown>).document = {
      getElementById: () => bootEl,
      createElement: () => ({}),
      documentElement: { hasAttribute: () => true },
    };
    (globalThis as Record<string, unknown>).window = { setTimeout: (f: () => void) => { deadline = f; return 1; } };
    (globalThis as Record<string, unknown>).getComputedStyle = () => ({ opacity: "1" });
    (globalThis as Record<string, unknown>).location = { hostname: "app.still.fail" };
    Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });
    (globalThis as Record<string, unknown>).requestAnimationFrame = () => 1;

    bootWaits();
    const runDeadline = deadline as (() => void) | null;
    assert.ok(runDeadline !== null);
    runDeadline();
    assert.match(kids[0]!.textContent ?? "", /longer than usual/i);
    await bootMarkOut();
    assert.equal(mark.style.opacity, "0");
    bootFailed();
    assert.equal(mark.style.opacity, "1", "terminal bootFailed must restore faded mark");
    assert.match(kids[0]!.textContent ?? "", /did not finish loading/i, "terminal bootFailed must upgrade slow-load copy");
    assert.equal(kids.filter((x) => x.className === "again").length, 1, "existing reload button must be reused");

    // bootGoesWithFirstFrame invokes onPresented only on first successful present().
    let presented = 0;
    let shouldThrow = true;
    const fakeHost = { present() { if (shouldThrow) throw new Error("gpu lost"); return 7; } };
    bootGoesWithFirstFrame(fakeHost, () => { presented++; });
    assert.throws(() => fakeHost.present(), /gpu lost/);
    assert.equal(presented, 0, "throwing present() must not trigger onPresented");
    shouldThrow = false;
    assert.equal(fakeHost.present(), 7);
    assert.equal(presented, 1, "first successful present() must invoke onPresented synchronously");
    assert.equal(fakeHost.present(), 7);
    assert.equal(presented, 1, "subsequent present() must not re-invoke onPresented");
  } finally {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevCS === undefined) delete (globalThis as Record<string, unknown>).getComputedStyle;
    else (globalThis as Record<string, unknown>).getComputedStyle = prevCS;
    if (prevLoc === undefined) delete (globalThis as Record<string, unknown>).location;
    else (globalThis as Record<string, unknown>).location = prevLoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    if (prevRaf === undefined) delete (globalThis as Record<string, unknown>).requestAnimationFrame;
    else (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
  }
});
