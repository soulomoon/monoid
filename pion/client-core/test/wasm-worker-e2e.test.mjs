// End-to-end Chromium verification of the real `web/src/core/worker.ts` running compiled
// `pion/client-core` wasm32: startup, OPFS+IDB persistence, multi-tab BroadcastChannel relay,
// Web Lock leader takeover on tab close, and zero loading of `client/core-ts`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";

const dir = process.env.PION_CORE_WASM_DIR;
assert.ok(dir, "Set PION_CORE_WASM_DIR to the pinned runtime and core_runtime wasm builds");

const sqlite = import.meta.resolve("@sqlite.org/sqlite-wasm");

const workerBundle = execFileSync(process.env.ESBUILD_BINARY_PATH ?? "esbuild", [
  join(import.meta.dirname, "../../../web/src/core/worker.ts"),
  "--bundle", "--format=esm", "--define:__BUILD__='\"0.1.0-e2e\"'", "--define:__MBUI_VERSION__='\"e2e\"'", "--define:import.meta.env.DEV=true",
  "--external:./iroh-pkg/built.js",
  "--external:./iroh-pkg/stillfail_iroh_wasm.js",
  "--alias:@sqlite.org/sqlite-wasm=/sqlite.mjs",
  "--external:/sqlite.mjs",
], { maxBuffer: 48 * 1024 * 1024 });
assert.doesNotMatch(workerBundle.toString("utf8"), /client\/core-ts|@stillfail\/core-ts/, "worker bundle must not reference client/core-ts");

const js = "text/javascript";
const files = new Map([
  ["/", ["text/html", "<!doctype html><link rel=icon href='data:,'><title>Worker E2E</title>"]],
  ["/worker.js", [js, workerBundle]],
  ["/iroh-pkg/built.js", [js, "export const BUILT_AT = 1797116149000;\n"]],
  ["/iroh-pkg/stillfail_iroh_wasm.js", [js, 'export default async function initIroh() {}\nexport async function bind() { throw new Error("offline test"); }\n']],
  ["/pion_wasm_rt.mjs", [js, readFileSync(join(dir, "pion_wasm_rt.mjs"))]],
  ["/core.wasm", ["application/wasm", readFileSync(join(dir, "core.wasm"))]],
  ["/core.opt.wasm", ["application/wasm", readFileSync(join(dir, "core.opt.wasm"))]],
  ["/sqlite.mjs", [js, readFileSync(new URL("index.mjs", sqlite))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL("sqlite3.wasm", sqlite))]],
]);

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const entry = files.get(path);
  if (!entry) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": entry[0], "cache-control": "no-store" }).end(entry[1]);
});

test("real web/src/core/worker.ts boots Pion wasm32, relays across tabs, and takes over on leader close", async t => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  t.after(() => browser.close());

  for (const file of ["core.wasm", "core.opt.wasm"]) {
    const context = await browser.newContext();
    try {
      const failures = [];
      const watch = page => {
        page.on("pageerror", e => failures.push("pageerror: " + e.message));
        page.on("console", m => { if (m.type() === "error") failures.push("console: " + m.text()); });
      };
      const tab1 = await context.newPage();
      const tab2 = await context.newPage();
      watch(tab1);
      watch(tab2);
      await tab1.goto(origin);
      await tab2.goto(origin);

      const workerUrl = `/worker.js?pionCore=/${file}&pionRt=/pion_wasm_rt.mjs&pionDir=e2e-${file.replace(".", "-")}`;
      const startPageWorker = async (page, url) => page.evaluate(u => new Promise((resolve, reject) => {
        const w = new Worker(u, { type: "module" });
        const seen = [];
        globalThis.__w = w;
        globalThis.__seen = seen;
        const timer = setTimeout(() => reject(new Error("timeout waiting for accounts; seen=" + JSON.stringify(seen))), 20000);
        w.onerror = e => { clearTimeout(timer); reject(new Error("worker error: " + e.message)); };
        w.onmessage = e => {
          seen.push(e.data);
          if (e.data?.fatal) { clearTimeout(timer); reject(new Error("worker fatal: " + e.data.fatal)); return; }
          if (e.data?.id === 1 && ("value" in e.data || "same" in e.data)) {
            clearTimeout(timer);
            resolve(seen.slice());
          }
        };
        w.postMessage({ id: 1, subscribe: { topic: "accounts" }, keyed: true });
      }), workerUrl);

      // 1. Tab 1 becomes leader and boots Pion Wasm core against OPFS + IDB.
      const t1Boot = await startPageWorker(tab1, workerUrl);
      assert.ok(t1Boot.some(m => m?.id === 1 && Array.isArray(m.value)), `${file} tab1 accounts: ${JSON.stringify(t1Boot)}`);
      t.diagnostic(`WORKER_E2E_TAB1 ${file} frames=${t1Boot.length}`);

      // 2. Tab 2 joins as follower and receives relayed Pion Wasm responses over BroadcastChannel.
      const t2Boot = await startPageWorker(tab2, workerUrl);
      assert.ok(t2Boot.some(m => m?.id === 1 && Array.isArray(m.value)), `${file} tab2 accounts: ${JSON.stringify(t2Boot)}`);
      t.diagnostic(`WORKER_E2E_TAB2 ${file} frames=${t2Boot.length}`);

      // 3. Close Tab 1 -> Tab 2 must receive { rejoin: true } and take over CORE_LOCK on the same OPFS + IDB!
      const takeoverPromise = tab2.evaluate(() => new Promise((resolve, reject) => {
        const w = globalThis.__w;
        const after = [];
        let rejoined = false;
        const timer = setTimeout(() => reject(new Error("timeout waiting for takeover; after=" + JSON.stringify(after))), 20000);
        w.onmessage = e => {
          after.push(e.data);
          if (e.data?.fatal) { clearTimeout(timer); reject(new Error("takeover fatal: " + e.data.fatal)); return; }
          if (e.data?.rejoin) {
            rejoined = true;
            w.postMessage({ id: 2, subscribe: { topic: "accounts" }, keyed: true });
          } else if (rejoined && e.data?.id === 2 && Array.isArray(e.data.value)) {
            clearTimeout(timer);
            resolve(after);
          }
        };
      }));

      await tab1.close();
      const takeover = await takeoverPromise;
      assert.ok(takeover.some(m => m?.rejoin === true), `${file} missing rejoin`);
      assert.ok(takeover.some(m => m?.id === 2 && Array.isArray(m.value)), `${file} missing post-takeover accounts`);
      t.diagnostic(`WORKER_E2E_TAKEOVER ${file} frames=${takeover.length}`);
      assert.deepEqual(failures, []);
    } finally {
      await context.close();
    }
  }
});
