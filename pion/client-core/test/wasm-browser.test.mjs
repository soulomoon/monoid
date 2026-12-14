// Run with Node 24, root and client/core-ts pnpm dependencies, Chromium, esbuild and the same
// PION_CORE_WASM_DIR as wasm-host.test.mjs. Set CHROMIUM and ESBUILD_BINARY_PATH for local tools.
// The test serves only these artifacts, on a new loopback origin in a temporary browser profile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";

const dir = process.env.PION_CORE_WASM_DIR;
assert.ok(dir, "Set PION_CORE_WASM_DIR to the pinned runtime and the two core_runtime builds");
const builds = ["core.wasm", "core.opt.wasm"];
const sqlite = import.meta.resolve("@sqlite.org/sqlite-wasm");
const session = execFileSync(process.env.ESBUILD_BINARY_PATH ?? "esbuild", [
  join(import.meta.dirname, "wasm-session.mjs"), "--bundle", "--format=esm",
  "--external:/sqlite.mjs", "--external:/pion_wasm_rt.mjs",
], { maxBuffer: 16 * 1024 * 1024 });
const opfs = execFileSync(process.env.ESBUILD_BINARY_PATH ?? "esbuild", [
  join(import.meta.dirname, "wasm-opfs.mjs"), "--bundle", "--format=esm", "--minify",
  "--alias:@stillfail/core-ts/wasm-sql=" + join(import.meta.dirname, "../../../client/core-ts/src/hosts/wasm-sql.ts"),
  "--alias:@stillfail/core-ts/web=" + join(import.meta.dirname, "../../../client/core-ts/src/hosts/web.ts"),
  "--alias:@sqlite.org/sqlite-wasm=/sqlite.mjs", "--external:/sqlite.mjs", "--external:/pion_wasm_rt.mjs",
], { maxBuffer: 48 * 1024 * 1024 });
const js = "text/javascript";
const files = new Map([
  ["/", ["text/html", "<!doctype html><link rel=icon href='data:,'><title>Worker test</title>"]],
  ["/echo.mjs", [js, 'postMessage("ready"); onmessage = e => postMessage(e.data)']],
  ["/worker.mjs", [js, `
    postMessage("ready");
    onmessage = async e => {
      try {
        const { verify } = await import("/session.js");
        postMessage(await verify(e.data));
      } catch (error) {
        postMessage({ error: error.stack });
      }
    };`]],
  ["/session.js", [js, session]],
  ["/opfs.js", [js, opfs]],
  ["/sqlite.mjs", [js, readFileSync(new URL("index.mjs", sqlite))]],
  ["/sqlite3.wasm", ["application/wasm", readFileSync(new URL("sqlite3.wasm", sqlite))]],
  ["/pion_wasm_rt.mjs", [js, readFileSync(join(dir, "pion_wasm_rt.mjs"))]],
  ...builds.map(name => ["/" + name, ["application/wasm", readFileSync(join(dir, name))]]),
]);

function send(page, url, data) {
  return page.evaluate(({ url, data }) => new Promise((resolve, reject) => {
    const worker = new Worker(url, { type: "module" });
    const deadline = setTimeout(() => fail("Worker timeout"), 30000);
    function done() { clearTimeout(deadline); worker.terminate() }
    function fail(reason) { done(); reject(new Error(reason)) }
    worker.onerror = e => fail(e.message || "Worker failed to load");
    let ready = false;
    worker.onmessage = e => {
      if (!ready) {
        if (e.data !== "ready") return fail("Missing ready");
        ready = true;
        console.log(url, "ready");
        worker.postMessage(data);
        return;
      }
      done();
      resolve(e.data);
    };
  }), { url, data });
}

// Keep one worker on each page until its peer has actually requested the lock.
async function command(page, data) {
  const result = await page.evaluate(data => {
    if (!window.worker) {
      const w = window.worker = new Worker("/opfs.js", { type: "module" });
      const answers = [];
      let waiting;
      function receive(value) {
        if (waiting) waiting(value);
        else answers.push(value);
      }
      w.onerror = e => receive({ error: e.message || "worker error" });
      w.onmessage = e => e.data === "ready" ? w.postMessage(data) : receive(e.data);
      window.next = () => new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error("worker timeout")), 30000);
        waiting = value => {
          clearTimeout(deadline);
          waiting = undefined;
          resolve(value);
        };
        if (answers.length) waiting(answers.shift());
      });
    } else if (data === "write" || data.role === "alive") {
      window.worker.postMessage(data);
    }
    return window.next();
  }, data);
  if (result.error) throw new Error(result.error);
  return result;
}

async function handoff(browser, origin, watch, file, mode, count) {
  const context = await browser.newContext();
  try {
    const [a, b] = await Promise.all([context.newPage(), context.newPage()]);
    await watch(context);
    for (const page of [a, b]) {
      await page.goto(origin);
      assert.equal(await page.evaluate(() => isSecureContext), true);
    }
    const seed = await send(a, "/opfs.js", { role: "seed", count });
    if (seed.error) throw new Error(seed.error);
    assert.equal(seed.seed, count);
    assert.equal(seed.storage.upgraded, true);
    assert.equal(seed.storage.accounts, "original");
    const boot = await send(a, "/opfs.js", {role:"boot", file, count});
    if (boot.error) throw new Error(boot.error);
    assert.equal(boot.closed, true);
    assert.equal(boot.step.started, 1);
    assert.equal(boot.bytes, count);
    assert.deepEqual(await command(a, { role: "writer", file, count, mode }), {holder:true});
    assert.deepEqual(await command(b, { role: "reader", count }), { waiting: true });
    const writer = await command(a, "ready");
    assert.ok(writer.step.conn > boot.step.conn);
    assert.equal(writer.bytes, count);
    assert.equal(writer.step.started, 1);
    const start = performance.now();
    const outcome = await command(a, "write");
    if (mode === "inflight") {
      assert.deepEqual(outcome, {events:["strict","issued"], pending:true});
    } else {
      assert.deepEqual((outcome.accountWrite ?? outcome).events, ["strict","issued","success","complete",0]);
    }
    if (mode === "close") assert.equal(outcome.closed, true);
    else await a.evaluate(() => window.worker.terminate());
    const reader = await command(b, "read");
    const handoffMs = Math.round((performance.now() - start) * 10) / 10;
    assert.equal(reader.bytes, count);
    assert.equal(reader.trigger, count + 1);
    assert.deepEqual(reader.followerCalls, []);
    assert.equal(reader.storage.connSeq, writer.step.conn);
    assert.equal(reader.storage.preserved, true);
    if (mode !== "inflight") assert.equal(reader.storage.accounts, "replacement");
    else assert.ok(["original", "replacement"].includes(reader.storage.accounts));
    return { file, mode, seed, boot, writer, outcome, reader, handoffMs };
  } finally {
    await context.close();
  }
}

test("signed-out Pion sessions in dedicated workers", async t => {
  const failures = [];
  const server = createServer((req, res) => {
    const file = files.get(req.url);
    if (!file || req.method !== "GET" || req.headers.host !== server.address().address + ":" + server.address().port) {
      failures.push("unlisted request");
      return res.writeHead(404).end();
    }
    res.writeHead(200, {
      "Content-Type": file[0],
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src data:",
    });
    res.end(file[1]);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
      chromiumSandbox: true,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    console.log("Chromium", browser.version(), origin);
    async function watch(context) {
      for (const page of context.pages()) {
        page.on("console", msg => console.log(msg.type(), msg.text()));
        page.on("pageerror", e => failures.push(e.message));
        page.on("requestfailed", r => failures.push(r.failure()?.errorText));
      }
      await context.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin === origin && files.has(url.pathname) && !url.search) return route.continue();
        failures.push("blocked request");
        return route.abort();
      });
    }
    const page = await browser.newPage();
    await watch(page.context());
    await page.goto(origin);
    assert.equal(await page.evaluate(() => isSecureContext), true);
    assert.equal(await send(page, "/echo.mjs", "echo"), "echo");
    const sends = await page.evaluate(async () => (await import("/session.js")).probeSend());
    t.diagnostic("PAYLOAD " + JSON.stringify(sends));
    for (const async of [false, true]) {
      const [none, empty, data, failure] = sends.filter(r => r.async === async);
      assert.deepEqual(none.args, [0,0,0,0]);
      assert.ok(empty.args[2] > 0 && empty.args[3] === 0, "empty payload arrived as NULL");
      assert.equal(empty.text, "π");
      assert.deepEqual(empty.data, []);
      assert.deepEqual(data.data, [0,255,7]);
      assert.equal(data.args[3], 3);
      assert.ok(failure.args[2] > 0 && failure.args[3] === 1);
    }
    for (const file of builds) for (const mode of ["stop","start","callback","multiple"]) {
      const context = await browser.newContext();
      try {
        const a = await context.newPage(), b = await context.newPage();
        await watch(context);
        for (const tab of [a,b]) await tab.goto(origin);
        const first = await command(a, {role:"shutdown",file,mode});
        t.diagnostic("SHUTDOWN " + JSON.stringify({file, ...first}));
        // A failed pause requires termination of the dedicated worker.
        if (mode === "multiple") await a.evaluate(() => window.worker.terminate());
        if (mode !== "start" && mode !== "multiple") {
          const next = await command(b, {role:"takeover"});
          const alive = await command(a, {role:"alive"});
          t.diagnostic("TAKEOVER " + JSON.stringify({file, mode, next, alive}));
          assert.deepEqual(next, {lock:"stillfail-core",integrity:"ok",value:73});
          assert.deepEqual(alive, {alive:true});
        }
        assert.deepEqual(failures, []);
      } finally { await context.close() }
    }
    for (const file of builds) {
      for (const scenario of [
        [{role:"db-seed"}, {role:"db-open"}, {role:"db-read"}],
        [{role:"db-stop",abort:false}], [{role:"db-stop",abort:true}],
      ]) {
        const context = await browser.newContext();
        try {
          const tab = await context.newPage();
          const peer = scenario.length > 1 ? await context.newPage() : tab;
          await watch(context);
          for (const page of context.pages()) await page.goto(origin);
          for (const data of scenario) {
            const reply = await send(data.role === "db-read" ? peer : tab, "/opfs.js", {file, ...data});
            t.diagnostic("DATABASE " + JSON.stringify({file, ...data, ...reply}));
            if (reply.error) throw new Error(reply.error);
            if (data.role === "db-open") assert.equal(reply.closed, true);
            if (data.role === "db-read") assert.deepEqual(reply.values, [20,21,22,23,24,25,26]);
            assert.deepEqual(failures, []);
          }
        } finally { await context.close() }
      }
    }
    for (const file of builds) {
      const tab = await browser.newPage();
      try {
        await watch(tab.context());
        await tab.goto(origin);
        for (const role of ["idb-seed", "idb", "idb-read", "idb-errors"]) {
          const reply = await send(tab, "/opfs.js", {role, file});
          t.diagnostic("IDB " + JSON.stringify({file, role, ...reply}));
          if (reply.error) throw new Error(reply.error);
          if (role === "idb-seed") assert.ok(reply.available, "WebHost works, JSPI unavailable for Pion");
          assert.deepEqual(failures, []);
        }
      } finally {
        await tab.close();
      }
    }
    for (const file of builds) {
      for (const data of [
        {role:"accounts"}, {role:"barrier", abort:false}, {role:"barrier", abort:true},
        ...["{", "[]", null, "{}", "[{}]"].map(text => ({role:"accounts", text})),
      ]) {
        const tab = await browser.newPage();
        try {
          await watch(tab.context());
          await tab.goto(origin);
          const reply = await send(tab, "/opfs.js", {file, ...data});
          t.diagnostic("ACCOUNT " + JSON.stringify({file, ...data, ...reply}));
          if (reply.error) throw new Error(reply.error);
          assert.deepEqual(failures, []);
          if (data.text === undefined) continue;
          const unread = data.text !== null && data.text !== "[]";
          assert.equal(reply.before, unread ? "unknown" : "signed-out");
          assert.equal(reply.started, 1);
          assert.equal(reply.unchanged, true);
          assert.equal(reply.ownerKept, unread);
          assert.equal(reply.choiceUnchanged, unread);
          assert.equal(reply.remaining, 0);
          if (unread) assert.equal(reply.choiceWrites, 0);
        } finally { await tab.close() }
      }
    }
    for (const file of builds) for (const abort of [false, true]) {
      const context = await browser.newContext();
      const tab = await context.newPage(), peer = await context.newPage();
      try {
        await watch(context);
        await peer.goto(origin);
        await tab.goto(origin);
        for (const role of ["idb-seed", "interrupt", "after-stop"]) {
          const reply = await send(role === "after-stop" ? peer : tab, "/opfs.js", { role, file, abort });
          t.diagnostic("STOP " + JSON.stringify({file, role, abort, ...reply}));
          if (reply.error) throw new Error(reply.error);
          assert.deepEqual(failures, []);
        }
      } finally {
        await context.close();
      }
    }
    for (const file of builds) {
      const result = await send(page, "/worker.mjs", file);
      t.diagnostic(file + " " + JSON.stringify(result));
      if (result.error) throw new Error(result.error);
      assert.deepEqual(failures, []);
      for (const [mode, count] of [["close",17], ["committed",29], ["inflight",37]]) {
        const report = await handoff(browser, origin, watch, file, mode, count);
        t.diagnostic("OPFS " + JSON.stringify(report));
        assert.deepEqual(failures, []);
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      console.log("Closed browser and server");
    }
  }
});
