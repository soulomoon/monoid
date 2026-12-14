// Web boot handoff (`pion/app/web/app.js`, `pion/app/web/stillfail_web.mjs`, `web/src/mbui/core.ts`):
// async Wasm module load/boot errors must reject to the host page's `bootFailed()` reload UI and must never
// let `core.ts` continue to register the Service Worker `stillfailShowing` handler on a dead page.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const APP_JS = readFileSync(new URL("../pion/app/web/app.js", import.meta.url), "utf8");
const CORE_TS = readFileSync(new URL("../web/src/mbui/core.ts", import.meta.url), "utf8");

test("web boot skips an optional asset whose download fails after successful headers", async (t) => {
  const { fetchOptionalAsset } = await import("../web/src/mbui/boot.ts");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1, 2));
      controller.error(new TypeError("download interrupted"));
    },
  });
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
  assert.equal(await fetchOptionalAsset("/font.woff2"), null);
});

test("web boot gives complete assets their bytes and skips missing assets", async (t) => {
  const { fetchOptionalAsset } = await import("../web/src/mbui/boot.ts");
  const bytes = Uint8Array.of(1, 2, 3);
  t.mock.method(globalThis, "fetch", async (url: string) => url === "/font.woff2"
    ? new Response(bytes)
    : new Response("Not found", { status: 404 }));
  assert.deepEqual(await fetchOptionalAsset("/font.woff2"), bytes);
  assert.equal(await fetchOptionalAsset("/missing.woff2"), null);
});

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

test("web boot keeps the ground until the host presents its first frame", async (t) => {
  const { bootGoesWithFirstFrame } = await import("../web/src/mbui/boot.ts");
  const calls: string[] = [];
  const frames: (() => void)[] = [];
  const notify: (() => void)[] = [];
  const globals = globalThis as Record<string, unknown>;
  for (const name of ["document", "requestAnimationFrame"]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globals[name];
    });
  }
  globals.document = {
    getElementById: () => ({ remove: () => calls.push("removed") }),
    documentElement: { hasAttribute: () => true },
  };
  globals.requestAnimationFrame = (fn: () => void) => { calls.push("scheduled"); return frames.push(fn); };
  const host = {
    present() { return false; },
    setOnFirstPresented(fn: () => void) { notify.push(fn); },
  };
  const presented = () => calls.push("presented");
  bootGoesWithFirstFrame(host, presented);
  assert.equal(host.present(), false);
  assert.equal(host.present(), false);
  assert.deepEqual(calls, []);
  assert.equal(notify.length, 1);
  notify[0]!();
  notify[0]!();
  assert.deepEqual(calls, ["presented", "scheduled"]);
  frames[0]!();
  assert.deepEqual(calls, ["presented", "scheduled", "removed"]);

  calls.length = 0;
  bootGoesWithFirstFrame(undefined, presented);
  assert.deepEqual(calls, ["removed"]);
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
    (globalThis as Record<string, unknown>).window = { setTimeout: (f: () => void, ms: number) => {
      assert.equal(ms, 15_000);
      deadline = f;
      return 1;
    } };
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

test("only the app path hints the four boot files and never waits for a link event", async (t) => {
  Object.assign(globalThis, { __MBUI_VERSION__: "abc" });
  t.after(() => { Reflect.deleteProperty(globalThis, "__MBUI_VERSION__"); });
  const { preloadApp, appFile } = await import("../web/src/mbui/boot.ts");
  const start = readFileSync(new URL("../web/src/mbui/start.ts", import.meta.url), "utf8");
  assert.equal(start.match(/preloadApp\(/g)?.length, 1);
  assert.match(start, /function app\(\)[^}]*preloadApp\(\);\s*import\("\.\/core.ts"\)/);
  assert.equal(appFile("app.js"), "/mbui/app.js?b=abc");
  const links: unknown[] = [];
  const doc = {
    createElement(tag: string) { return { tag }; },
    head: { appendChild(link: unknown) { links.push(link); } },
  };
  assert.equal(preloadApp(doc as unknown as Document), undefined);
  assert.deepEqual(links, [
    { tag: "link", rel: "preload", as: "fetch", crossOrigin: "anonymous", href: appFile("stillfail_web.wasm") },
    { tag: "link", rel: "preload", as: "script", href: appFile("host.js") },
    { tag: "link", rel: "preload", as: "script", href: appFile("app.js") },
    { tag: "link", rel: "modulepreload", href: appFile("stillfail_web.mjs") },
  ]);
  doc.head.appendChild = () => { throw new Error("no resource hints"); };
  assert.doesNotThrow(() => preloadApp(doc as unknown as Document));
});

// Run the page from its first font request through the app script, with a separate promise for each wait.
function startPage(standalone = false) {
  const start = CORE_TS.indexOf("const starting = fetchCarried(");
  const end = CORE_TS.indexOf("for (const name of [", start);
  assert.ok(start > 0 && end > start);
  const font = Promise.withResolvers<void>(), accounts = Promise.withResolvers<void>(), fade = Promise.withResolvers<void>();
  const calls: string[] = [];
  const hooks: { __mbBeforeRun?: () => Promise<void>; __mbappBoot?: (p: Promise<unknown>) => void } = {};
  const boot = vm.runInNewContext(stripTypeScriptTypes(`(async () => { ${CORE_TS.slice(start, end)} })()`), {
    globalThis: hooks, interLatin: "font", fetchCarried: () => font.promise, appFile: (name: string) => name,
    host: () => ({}), bootGoesWithFirstFrame() {}, PREVIEW_ORIGIN: "", takeShare() {},
    cores: { get handOver() { calls.push("accounts"); return accounts.promise; } },
    referral: { want() { calls.push("claim"); } },
    bootMarkOut: () => { calls.push("fade"); return fade.promise; },
    bootWaits: () => calls.push("wait"),
    load(name: string) {
      calls.push(name);
      if (name !== "app.js" || standalone) return;
      const before = hooks.__mbBeforeRun!();
      assert.equal(hooks.__mbBeforeRun!(), before);
      hooks.__mbappBoot!(before.then(() => calls.push("main")));
    },
  }) as Promise<void>;
  return { font, accounts, fade, calls, boot, hooks };
}

test("the app starts to load before the font and accounts arrive, but main waits for both and the mark", async () => {
  const settled = () => new Promise<void>((done) => setImmediate(done));
  for (const standalone of [false, true]) {
    const page = startPage(standalone);
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js"]);
    page.font.resolve();
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts"]);
    page.accounts.resolve();
    await settled();
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade"]);
    page.fade.resolve();
    await page.boot;
    assert.deepEqual(page.calls, ["host.js", "app.js", "accounts", "claim", "fade", "wait", ...(standalone ? [] : ["main"])]);
    assert.deepEqual(page.hooks, {});
  }
});

test("a failed handover rejects boot and removes the hooks before main", async () => {
  const page = startPage();
  page.font.resolve();
  await new Promise<void>((done) => setImmediate(done));
  page.accounts.reject(new Error("handover failed"));
  await assert.rejects(page.boot, /handover failed/);
  assert.deepEqual(page.calls, ["host.js", "app.js", "accounts"]);
  assert.deepEqual(page.hooks, {});
});
