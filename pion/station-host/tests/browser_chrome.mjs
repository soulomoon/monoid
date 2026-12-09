import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(new URL("../../../station/package.json", import.meta.url));
const WebSocket = require("ws");
const [binary, chrome] = process.argv.slice(2);
assert.ok(binary && chrome, "pass the compiled station and a Chrome or Chromium executable");
const data = await mkdtemp(join(tmpdir(), "pion-browser-chrome-"));
const run = join(data, "run");
await mkdir(run);
await writeFile(join(data, "BUILD"), "1\n");
await writeFile(join(data, "config.json"), JSON.stringify({
  browser: { binary: chrome, headless: true },
  profiles: [{ id: "local", runtime: "claude", home: join(data, "account") }],
}));
const watcher = watch(run, { signal: AbortSignal.timeout(10000) });
let next = watcher.next();
const station = spawn(binary, ["run", "--data", data, "--app", data], {
  env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_PARTS_DOOR: "1" },
  stdio: ["ignore", "ignore", "inherit"],
});
const exited = once(station, "exit");
const sockets = [];
const loaded = new EventTarget();
const pages = createServer((req, res) => {
  if (req.url.startsWith("/loaded/")) {
    loaded.dispatchEvent(new Event(req.url.slice("/loaded".length)));
    res.writeHead(204).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html" }).end(
    "<title>Fixture</title><script>addEventListener('pageshow', () => fetch('/loaded' + location.pathname, { method: 'POST' }))</script>",
  );
});
pages.listen(0, "127.0.0.1");
await once(pages, "listening");
const page = path => "http://127.0.0.1:" + pages.address().port + path;
try {
  let info;
  try {
    for (;;) {
      try {
        info = JSON.parse(await readFile(join(run, "mcp.json"), "utf8"));
        break;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await next;
      next = watcher.next();
    }
  } finally {
    await watcher.return();
  }
  const origin = "http://127.0.0.1:" + info.port;
  const make = async title => {
    const response = await fetch(origin + "/admin-api/sessions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, profile: "local", runtime: "claude" }),
    });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    const { key } = JSON.parse(raw);
    const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
    try { return { key, ...db.prepare("SELECT token FROM sessions WHERE key=?").get(key) }; }
    finally { db.close(); }
  };
  const browser = async (session, args = {}) => {
    const response = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { authorization: "Bearer " + session.token, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: args } }),
    });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    return JSON.parse(raw).result;
  };
  const open = async (session, result) => {
    const message = result.content[0].text;
    assert.equal(result.isError ?? false, false, message);
    const url = /DevTools for this chat: (ws:\/\/[^\n]+)/.exec(message)?.[1];
    assert.equal(url, "ws://127.0.0.1:" + info.port + "/browser/" + Buffer.from(session.key).toString("base64url"));
    const socket = new WebSocket(url, { handshakeTimeout: 15000 });
    sockets.push(socket);
    await once(socket, "open");
    return socket;
  };
  let id = 0;
  const cdp = async (socket, method, params = {}, sessionId, rawId) => {
    const requestId = rawId === undefined ? ++id : Number(rawId);
    return new Promise((resolve, reject) => {
      const abort = AbortSignal.timeout(12000);
      let listen;
      const finish = fn => value => {
        socket.off("message", listen);
        socket.off("error", fail);
        abort.removeEventListener("abort", timed);
        fn(value);
      };
      const fail = finish(reject);
      const timed = () => fail(new Error("no DevTools response for " + method));
      listen = data => {
        const doc = JSON.parse(data);
        if (doc.id === requestId) finish(resolve)(doc);
      };
      abort.addEventListener("abort", timed, { once: true });
      socket.on("message", listen);
      socket.on("error", fail);
      const body = JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) });
      socket.send('{"id":' + (rawId ?? requestId) + ',' + body.slice(1));
    });
  };
  const answer = async (...args) => {
    const result = await cdp(...args);
    assert.ok(result.result, JSON.stringify(result));
    return result.result;
  };

  const a = await make("Browser chat A");
  const b = await make("Browser chat B");
  assert.match((await browser(a, { action: "status" })).content[0].text, /Not running/);
  const first = await open(a, await browser(a));
  const second = await open(b, await browser(b, { action: "endpoint" }));
  assert.match((await answer(first, "Browser.getVersion")).product, /Chrome|Chromium/);
  const { targetId: t1 } = await answer(first, "Target.createTarget", { url: "about:blank" });
  const { targetId: t2 } = await answer(second, "Target.createTarget", { url: "about:blank" });
  assert.notEqual(t1, t2);
  const targets = async (socket, id) => {
    const visible = (await answer(socket, "Target.getTargets")).targetInfos;
    assert.deepEqual(visible.filter(target => target.type === "page").map(target => target.targetId), [id]);
    const context = visible.find(target => target.targetId === id)?.browserContextId;
    assert.ok(context);
    assert.ok(visible.every(target => target.browserContextId === context));
    return context;
  };
  const aContext = await targets(first, t1);
  const bContext = await targets(second, t2);
  assert.notEqual(aContext, bContext);
  const exponent = (await cdp(first, "Target.getTargets", {}, undefined, "7e2")).result.targetInfos;
  assert.ok(exponent.every(target => target.browserContextId === aContext));
  await answer(first, "Storage.setCookies", {
    cookies: [{ name: "parity-test", value: "fixture", url: "https://example.test/" }],
  });
  assert.deepEqual((await answer(second, "Storage.getCookies")).cookies, []);
  assert.ok((await cdp(first, "Target.attachToTarget", { targetId: t2, flatten: true })).error);
  assert.ok((await cdp(first, "Browser.close")).error);
  const { sessionId } = await answer(first, "Target.attachToTarget", { targetId: t1, flatten: true });
  const evaluated = await answer(first, "Runtime.evaluate", { expression: "6 * 7", returnByValue: true }, sessionId);
  assert.equal(evaluated.result.value, 42);
  const script = JSON.stringify("x".repeat(1024 * 1024)) + ".length";
  assert.equal((await answer(first, "Runtime.evaluate", { expression: script, returnByValue: true }, sessionId)).result.value, 1024 * 1024);
  assert.match((await browser(a, { action: "tabs" })).content[0].text, new RegExp(t1));
  assert.doesNotMatch((await browser(a, { action: "tabs" })).content[0].text, new RegExp(t2));
  assert.match((await browser(a, { action: "stop" })).content[0].text, /browser is closed/);
  assert.equal(await targets(second, t2), bContext);
  assert.equal((await answer(first, "Storage.getCookies")).cookies.find(cookie => cookie.name === "parity-test")?.value, "fixture");

  const screens = async (path, body, method = "POST") => {
    const response = await fetch(origin + "/admin-api/screens" + path, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const whenShown = async (pagePath, act) => {
    const [, result] = await Promise.all([once(loaded, pagePath, { signal: AbortSignal.timeout(12000) }), act()]);
    return result;
  };
  const opened = await whenShown("/one", () => screens("/browser", { id: "u_0123456789ab", url: page("/one") }));
  assert.deepEqual(opened, { status: 200, body: { screen: "browser:u_0123456789ab" } });
  assert.deepEqual(await screens("/browser", { id: "u_0123456789ab", url: page("/ignored") }), opened);
  assert.equal((await screens("/browser", { id: "u_0123456789AB", url: page("/one") })).status, 400);
  const listing = async () => {
    const read = await screens("", undefined, "GET");
    assert.equal(read.status, 200);
    assert.equal(read.body.browser, true);
    return read.body.screens.find(screen => screen.id === opened.body.screen);
  };
  const path = "/" + encodeURIComponent(opened.body.screen);
  assert.equal((await listing()).address, undefined);
  assert.equal(await targets(second, t2), bContext);
  assert.deepEqual(await whenShown("/two", () => screens(path + "/open-url", { url: page("/two") })), { status: 200, body: {} });
  assert.equal((await listing()).address, undefined);
  assert.deepEqual(await whenShown("/two", () => screens(path + "/reload", {})), { status: 200, body: {} });
  assert.deepEqual(await whenShown("/one", () => screens(path + "/back", {})), { status: 200, body: {} });
  assert.equal((await listing()).address, undefined);
  assert.deepEqual(await whenShown("/two", () => screens(path + "/forward", {})), { status: 200, body: {} });
  assert.equal((await listing()).address, undefined);
  // Close the member's target directly in the test's own Chrome process.
  const [debugPort, debugPath] = (await readFile(join(data, "browser", "profile", "DevToolsActivePort"), "utf8")).split("\n");
  const native = new WebSocket("ws://127.0.0.1:" + debugPort + debugPath);
  sockets.push(native);
  await once(native, "open");
  const { targetInfos } = await answer(native, "Target.getTargets");
  const memberTarget = targetInfos.find(target => target.url === page("/two"));
  assert.ok(memberTarget);
  await answer(native, "Target.closeTarget", { targetId: memberTarget.targetId });
  assert.equal((await screens(path + "/sleep", {})).status, 200);
  assert.equal((await listing()).sleeping, true);
  const stored = JSON.parse(await readFile(join(data, "browser/user-tabs.json"), "utf8"));
  assert.equal(stored.tabs.find(row => row.id === "u_0123456789ab")?.url, page("/two"));
  assert.equal((await screens(path + "/close", {})).status, 200);
  assert.equal(await listing(), undefined);

  if (process.platform === "linux") {
    const browserState = async () => JSON.parse(await readFile(join(data, "browser", "state.json"), "utf8"));
    const oldProcess = (await browserState()).running;
    const didClose = once(native, "close", { signal: AbortSignal.timeout(10000) });
    native.send(JSON.stringify({ id: ++id, method: "Browser.close" }));
    await didClose;
    const { setTimeout: delay } = await import("node:timers/promises");
    const signal = AbortSignal.timeout(10000);
    for (;;) {
      const stat = await readFile("/proc/" + oldProcess.pid + "/stat", "utf8").catch(error => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (stat === "" || stat[stat.lastIndexOf(")") + 2] === "Z") break;
      await delay(20, undefined, { signal });
    }
    const reopened = await open(a, await browser(a));
    assert.match((await answer(reopened, "Browser.getVersion")).product, /Chrome|Chromium/);
    assert.notEqual((await browserState()).running.pid, oldProcess.pid);
  }

  const missing = new WebSocket("ws://127.0.0.1:" + info.port + "/browser/" + Buffer.from("missing").toString("base64url"));
  sockets.push(missing);
  missing.on("error", () => {});
  const [request, response] = await once(missing, "unexpected-response");
  assert.equal(response.statusCode, 404);
  response.resume();
  request.destroy();
} finally {
  pages.close();
  for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  if (station.exitCode === null) station.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  await rm(data, { recursive: true, force: true });
}
