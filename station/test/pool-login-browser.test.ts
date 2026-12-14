import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { statusServer } from "../src/api/status.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { PoolBrowserKind as Kind, poolBrowserAction, poolBrowserFrame, poolBrowserRead, poolBrowserUpgrade } from "../src/browser/pool-browser-wire.ts";
import { poolCallbackPort, poolRequestAllowed, poolTabUrl } from "../src/browser/pool-navigation.ts";

import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import { servePoolBrowser } from "../src/browser/pool-browser-stream.ts";
import { PoolBrowser } from "../src/browser/pool-browser.ts";
import { Tabs } from "../src/browser/tabs.ts";
import { makeScreens } from "../src/screens/source.ts";
import { PoolLogins, PoolLoginRefused } from "../src/share/pool-login.ts";
import type { LoginJob } from "../src/accounts/login.ts";

test("pool browser frames use fixed big-endian lengths and keep raw payload bytes", async () => {
  const frame = poolBrowserFrame(Kind.frame, Buffer.from([255, 216, 0, 13, 10]));
  assert.deepEqual([...frame], [2, 0, 0, 0, 5, 255, 216, 0, 13, 10]);
  assert.throws(() => poolBrowserFrame(Kind.frame, Buffer.alloc(480 * 1024 + 1)));
  assert.throws(() => poolBrowserFrame(Kind.config, Buffer.alloc(480 * 1024 + 1)));
  assert.equal(poolBrowserFrame(Kind.config, Buffer.alloc(480 * 1024)).length, 480 * 1024 + 5);
  const ack = poolBrowserFrame(Kind.ack, Buffer.alloc(0));
  const paste = poolBrowserFrame(Kind.paste, Buffer.from("🧪abcdef"));
  const chunks = [Buffer.concat([ack.subarray(1), paste.subarray(0, 6)]), paste.subarray(6)];
  const reader = poolBrowserRead(async () => chunks.shift() ?? null, ack.subarray(0, 1));
  assert.deepEqual(await reader.next(), { kind: Kind.ack, payload: Buffer.alloc(0) });
  const body = await reader.next();
  assert.ok(body);
  assert.deepEqual(poolBrowserAction(body.kind, body.payload), { t: "paste", text: "🧪abcdef" });
  assert.equal(await reader.next(), null);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([16, 0, 2, 0, 1])).next(), /frame too large/);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([18, 0, 1, 0, 1])).next(), /frame too large/);
  await assert.rejects(poolBrowserRead(async () => null, Buffer.from([17, 0, 0])).next(), /ended inside/);
  assert.equal(poolBrowserAction(Kind.paste, Buffer.from([255])), null);
});

test("the pool browser accepts only the defined client actions", () => {
  const action = (kind: number, v: unknown) => poolBrowserAction(kind, Buffer.from(JSON.stringify(v)));
  assert.deepEqual(action(Kind.resize, { width: 2048, height: 20, scale: 3 }), { t: "resize", fit: { width: 1440, height: 400, scale: 2 } });
  assert.deepEqual(action(Kind.tab, { action: "switch", tabId: "A" }), { t: "switch", tabId: "A" });
  assert.equal(action(Kind.input, { t: "gamepad", index: 0, connected: false }), null);
  assert.equal(action(Kind.input, { t: "pointer", kind: "move", x: 0, y: 0, relative: true }), null);
  assert.equal(action(Kind.nav, { action: "open" }), null);
  assert.equal(poolBrowserUpgrade("keep-alive, Upgrade", "monoid-pool-browser"), true);
  assert.equal(poolBrowserUpgrade("not-upgrade", "monoid-pool-browser"), false);
});

test("pool login requests can reach the public web and only the command's callback port", async () => {
  const port = poolCallbackPort("https://login.example.com/code?redirect_uri=http%3A%2F%2F127.0.0.1%3A7887%2Fdone");
  assert.equal(port, 7887);
  assert.equal(poolCallbackPort("http://localhost:9191/start"), 9191);
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(poolRequestAllowed(`http://${host}:7887/done`, port), true);
    assert.equal(poolRequestAllowed(`http://${host}:7888/done`, port), false);
    assert.equal(poolRequestAllowed(`https://${host}:7887/done`, port), false);
  }
  for (const url of [
    "http://example.com", "file:///tmp/page", "chrome://settings", "javascript:void(0)", "ws://example.com",
    "https://10.77.2.30", "https://172.31.0.1", "https://192.168.0.1", "https://169.254.0.1", "https://100.64.0.1",
    "https://0x7f000001", "https://[::ffff:127.0.0.1]", "https://[fd00::1]", "https://[fe80::1]",
    "https://svc.m1.internal.", "https://printer.local.", "wss://192.168.0.1", "https://a:b@example.com",
  ]) assert.equal(poolRequestAllowed(url, port), false, url);
  assert.equal(poolRequestAllowed("https://example.com", port), true);
  const url = "https://site.example/path";
  assert.equal(await poolTabUrl(url, async () => [{ address: "8.8.8.8" }, { address: "10.0.0.1" }]), null);
  assert.equal(await poolTabUrl(url, async () => []), null);
  assert.equal(await poolTabUrl(url, async () => [{ address: "8.8.8.8" }]), url);
});


class BrowserFixture implements Cdp {
  respond?: (method: string, params: Record<string, unknown>) => Promise<unknown> | undefined;
  readonly sent: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  close!: () => void;
  readonly closed = new Promise<void>((resolve) => { this.close = resolve; });
  #listeners = new Set<(event: CdpEvent) => void>();
  #next = 0;

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
    this.sent.push({ method, params, sessionId });
    const reply = this.respond?.(method, params);
    if (reply) return reply;
    if (method === "Target.createTarget") {
      const targetId = `tab-${++this.#next}`;
      this.page(targetId, String(params.browserContextId));
      return { targetId };
    }
    if (method === "Fetch.getResponseBody") return { body: "fixture", base64Encoded: false };
    if (method === "Target.closeTarget") {
      this.emit("Target.targetDestroyed", { targetId: params.targetId });
      return { success: true };
    }
    return {};
  }

  emit(method: string, params: object, sessionId?: string) {
    for (const listener of [...this.#listeners]) listener({ method, params, sessionId });
  }

  page(id: string, context: string) {
    const targetInfo = { targetId: id, browserContextId: context, type: "page", url: "about:blank", title: "" };
    this.emit("Target.targetCreated", { targetInfo });
    this.emit("Target.attachedToTarget", { targetInfo, sessionId: `session-${id}`, waitingForDebugger: true });
  }

  on(listener: (event: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}

async function poolFixture(connectView: () => Cdp = () => new BrowserFixture()) {
  const cdp = new BrowserFixture();
  const screens = makeScreens();
  const tabs = new Tabs({ cdp, screens, connect: async () => new BrowserFixture(), now: () => 0, activity: () => {} });
  tabs.isolateContext("pool-context");
  await tabs.start();
  const asked: string[] = [];
  let disposed = 0;
  const browser = new PoolBrowser({
    cdp, context: "pool-context", connect: async () => connectView(), callbackPort: 7887, now: () => 0, used: () => {},
    noteRequest: (url) => asked.push(url), noteNavigation: () => {},
    dispose: () => { disposed++; },
  });
  const primary = await browser.start("https://example.com/login");
  return { cdp, screens, tabs, asked, primary, browser, disposed: () => disposed };
}

test("only the pool browser sees its tabs and all tab requests are checked", async () => {
  const { cdp, screens, tabs, browser, primary, asked, disposed } = await poolFixture();
  try {
    cdp.page("foreign", "other-context");
    cdp.page("popup", "pool-context");
    assert.deepEqual(screens.list().map((screen) => screen.id), ["browser:foreign"]);
    await assert.rejects(tabs.openTarget(primary, { codecs: ["jpeg"], maxWidth: 1280, maxHeight: 900 }, { sized() {} }));
    assert.deepEqual(browser.tabs().tabs.map((tab) => [tab.id, tab.primary]), [[primary, true], ["popup", false]]);
    cdp.emit("Fetch.requestPaused", { requestId: "a", request: { url: "https://10.0.0.1/image.png" }, resourceType: "Image" }, "session-popup");
    cdp.emit("Fetch.requestPaused", { requestId: "b", request: { url: "http://127.0.0.1:7887/done" }, resourceType: "Document" }, "session-popup");
    cdp.emit("Fetch.requestPaused", { requestId: "c", request: { url: "http://127.0.0.1:7887/done" }, resourceType: "XHR" }, "session-popup");
    assert.deepEqual(asked, ["http://127.0.0.1:7887/done"]);
    assert.deepEqual(cdp.sent.filter((c) => c.method === "Fetch.failRequest").map((c) => c.params), [
      { requestId: "a", errorReason: "BlockedByClient" }, { requestId: "c", errorReason: "BlockedByClient" },
    ]);
    cdp.emit("Target.targetInfoChanged", { targetInfo: { targetId: "popup", browserContextId: "pool-context", title: "https://example.com/return?code=fixture", url: "https://example.com/return?code=fixture" } });
    assert.equal(browser.tabs().tabs.find((tab) => tab.id === "popup")?.host, "example.com");
    assert.doesNotMatch(JSON.stringify(browser.tabs()), /fixture|return|code=/);
    browser.switchTab("foreign");
    assert.equal(browser.tabs().active, primary);
    await browser.closeTab("foreign");
    await browser.closeTab(primary);
    assert.equal(cdp.sent.some((call) => call.method === "Target.closeTarget"), false);
    browser.switchTab("popup");
    assert.equal(browser.tabs().active, "popup");
    const selections: string[] = [];
    browser.watch({ changed: () => selections.push(browser.tabs().active), ended() {} });
    cdp.respond = (method, params) => {
      if (method === "Target.closeTarget" && params.targetId === "popup") {
        assert.equal(browser.tabs().active, primary);
        assert.deepEqual(selections, [primary]);
      }
    };
    await browser.closeTab("popup");
    assert.equal(browser.tabs().active, primary);
    for (let i = 0; i < 6; i++) cdp.page(`popup-${i}`, "pool-context");
    assert.equal(browser.tabs().tabs.length, 6);
    assert.ok(cdp.sent.some((call) => call.method === "Target.closeTarget" && call.params.targetId === "popup-5"));
    cdp.emit("Target.targetDestroyed", { targetId: primary });
    assert.equal(browser.open, false);
    assert.equal(disposed(), 1);
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("a self-closing pool tab can lose its view before the browser sees the target close", { timeout: 5000 }, async () => {
  const childView = new BrowserFixture();
  const primaryView = new BrowserFixture();
  const childPicture = Buffer.from([255, 216, 1, 255, 217]);
  const primaryPicture = Buffer.from([255, 216, 2, 255, 217]);
  for (const [view, sessionId, picture] of [[childView, "child-view", childPicture], [primaryView, "primary-view", primaryPicture]] as const) {
    view.respond = (method) => {
      if (method === "Target.attachToTarget") return Promise.resolve({ sessionId });
      if (method === "Page.startScreencast") {
        view.emit("Page.screencastFrame", { sessionId: 1, data: picture.toString("base64") }, sessionId);
      }
    };
  }
  let views = 0;
  const { cdp, browser, tabs, primary } = await poolFixture(() => views++ === 0 ? childView : primaryView);
  cdp.page("popup", "pool-context");
  browser.switchTab("popup");
  const [client, server] = duplexPair();
  const serving = servePoolBrowser(server, Buffer.alloc(0), browser, () => true);
  const chunks = client[Symbol.asyncIterator]();
  const frames = poolBrowserRead(async () => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  }, Buffer.alloc(0));
  try {
    let frame = false;
    let state = false;
    while (!frame || !state) {
      const next = await frames.next();
      assert.ok(next);
      assert.notEqual(next.kind, Kind.ended, next.payload.toString());
      if (next.kind === Kind.frame) {
        assert.deepEqual(next.payload, childPicture);
        frame = true;
        client.write(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
      }
      if (next.kind === Kind.state) {
        assert.equal(JSON.parse(next.payload.toString()).tabId, "popup");
        state = true;
      }
    }
    cdp.respond = (method) => {
      if (method === "Page.getNavigationHistory" && browser.tabs().active === "popup") {
        cdp.emit("Target.targetDestroyed", { targetId: "popup" });
        return Promise.reject(new Error("the popup session is gone"));
      }
    };
    childView.emit("Target.detachedFromTarget", { sessionId: "child-view" });
    assert.equal(browser.tabs().active, "popup");

    let switched = false;
    for (;;) {
      const next = await frames.next();
      assert.ok(next);
      assert.notEqual(next.kind, Kind.ended, next.payload.toString());
      if (next.kind === Kind.tabs) {
        const snapshot = JSON.parse(next.payload.toString());
        assert.equal(snapshot.active, primary);
        assert.deepEqual(snapshot.tabs.map((tab: { id: string }) => tab.id), [primary]);
        switched = true;
      }
      if (next.kind === Kind.frame) {
        assert.equal(switched, true);
        assert.deepEqual(next.payload, primaryPicture);
        assert.equal(views, 2);
        break;
      }
    }
  } finally {
    client.destroy();
    server.destroy();
    await serving;
    childView.close();
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool tabs open in their own window and are brought forward before they are cast", async () => {
  const views: BrowserFixture[] = [];
  const { cdp, browser, primary, tabs } = await poolFixture(() => { const view = new BrowserFixture(); views.push(view); return view; });
  try {
    await browser.openTab("https://93.184.215.14/magic", () => true);
    const created = cdp.sent.filter((call) => call.method === "Target.createTarget").map((call) => call.params);
    assert.deepEqual(created, [
      { url: "about:blank", browserContextId: "pool-context", newWindow: true, background: true },
      { url: "about:blank", browserContextId: "pool-context", newWindow: true, background: true },
    ]);
    const second = browser.tabs().active;
    assert.notEqual(second, primary);
    for (const id of [second, primary]) {
      const view = await browser.view(id, { width: 640, height: 480, scale: 1 });
      view.close();
      const methods = views.at(-1)!.sent.map((call) => call.method);
      const activated = views.at(-1)!.sent.find((call) => call.method === "Target.activateTarget");
      assert.deepEqual(activated?.params, { targetId: id });
      assert.ok(methods.indexOf("Target.activateTarget") < methods.indexOf("Page.startScreencast"), methods.join());
    }
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool pages and worker scripts keep existing policies and add the connection policy", async () => {
  const { cdp, browser, primary, tabs } = await poolFixture();
  try {
    const session = `session-${primary}`;
    const enable = cdp.sent.find((call) => call.method === "Fetch.enable" && call.sessionId === session);
    assert.deepEqual(enable?.params.patterns, [
      { urlPattern: "*" },
      { urlPattern: "*", requestStage: "Response", resourceType: "Document" },
      { urlPattern: "*", requestStage: "Response", resourceType: "Other" },
    ]);
    const responseHeaders = [
      { name: "Content-Security-Policy", value: "img-src 'none'" },
      { name: "Set-Cookie", value: "fixture=one; Secure" },
      { name: "Set-Cookie", value: "other=two; Secure" },
      { name: "Content-Encoding", value: "gzip" },
    ];
    cdp.emit("Fetch.requestPaused", { requestId: "page", resourceType: "Document", responseStatusCode: 200, responseStatusText: "OK", responseHeaders }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "redirect", resourceType: "Document", responseStatusCode: 302, responseHeaders: [{ name: "location", value: "https://example.com/next" }] }, session);
    await Promise.resolve();
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.continueResponse")?.params, { requestId: "redirect" });
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.fulfillRequest")?.params, {
      requestId: "page", responseCode: 200, responsePhrase: "OK", body: "Zml4dHVyZQ==",
      responseHeaders: [...responseHeaders.slice(0, 3), { name: "Content-Security-Policy", value: "connect-src https: wss: data: blob:" }],
    });
    cdp.emit("Target.attachedToTarget", {
      sessionId: "worker-session", waitingForDebugger: true,
      targetInfo: { targetId: "worker", browserContextId: "pool-context", type: "worker" },
    }, session);
    assert.deepEqual(cdp.sent.filter((call) => call.sessionId === "worker-session").map((call) => call.method), ["Runtime.runIfWaitingForDebugger"]);
    cdp.emit("Target.attachedToTarget", {
      sessionId: "shared-session", waitingForDebugger: true,
      targetInfo: { targetId: "shared", browserContextId: "pool-context", type: "shared_worker" },
    }, session);
    assert.ok(cdp.sent.some((call) => call.sessionId === "shared-session" && call.method === "Fetch.enable"));
    cdp.emit("Target.attachedToTarget", {
      sessionId: "service-session", waitingForDebugger: true,
      targetInfo: { targetId: "service", browserContextId: "pool-context", type: "service_worker" },
    });
    assert.ok(cdp.sent.some((call) => call.method === "Target.closeTarget" && call.params.targetId === "service"));
    assert.ok(!cdp.sent.some((call) => call.sessionId === "service-session"));
    assert.ok(cdp.sent.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument" && call.sessionId === session));
  } finally {
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("pool policy queues protected responses and skips ordinary scripts and failed resources", async () => {
  const { cdp, browser, primary, tabs, disposed } = await poolFixture();
  const body = Promise.withResolvers<unknown>();
  const completed = Promise.withResolvers<void>();
  const session = `session-${primary}`;
  const seen = (method: string) => cdp.sent.filter((call) => call.method === method).map((call) => call.params.requestId);
  cdp.respond = (method, params) => {
    if (method === "Fetch.getResponseBody") return body.promise;
    if (method === "Fetch.fulfillRequest" && params.requestId === "worker-59") completed.resolve();
    if (method === "Fetch.continueResponse" && params.requestId === "bad") return Promise.reject(new Error("the resource already failed"));
  };
  try {
    const responseHeaders = [{ name: "Content-Type", value: "application/javascript" }];
    cdp.emit("Fetch.requestPaused", { requestId: "chunk", resourceType: "Script", responseStatusCode: 200, responseHeaders,
      request: { headers: { "Sec-Fetch-Dest": "script" } } }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "bad", resourceType: "Other", responseErrorReason: "Failed" }, session);
    cdp.emit("Fetch.requestPaused", { requestId: "worker-request", resourceType: "Script",
      request: { url: "https://example.com/worker.js", headers: { "Sec-Fetch-Dest": "worker" } } }, session);
    assert.deepEqual(cdp.sent.find((call) => call.method === "Fetch.continueRequest")?.params, { requestId: "worker-request", interceptResponse: true });
    for (let i = 0; i < 60; i++) {
      cdp.emit("Fetch.requestPaused", { requestId: `worker-${i}`, resourceType: "Other", responseStatusCode: 200, responseHeaders }, session);
    }
    const expected = Array.from({ length: 60 }, (_, i) => `worker-${i}`);
    assert.deepEqual(seen("Fetch.getResponseBody"), expected.slice(0, 48));
    assert.deepEqual(seen("Fetch.continueResponse"), ["chunk", "bad"]);
    body.resolve({ body: "worker", base64Encoded: false });
    await completed.promise;
    assert.deepEqual(seen("Fetch.getResponseBody"), expected);
    assert.deepEqual(seen("Fetch.fulfillRequest"), expected);
    assert.deepEqual(seen("Fetch.failRequest"), []);
    assert.equal(browser.open, true);
    assert.equal(disposed(), 0);
  } finally {
    body.resolve({ body: "worker", base64Encoded: false });
    browser.close("cancelled");
    browser.detach();
    tabs.close();
  }
});

test("the same pool login can reconnect and role exit and terminal states close its browser", async () => {
  for (const state of ["done", "failed", "cancelled", "not_pool"] as const) {
    const { browser, tabs, disposed } = await poolFixture();
    let role = true;
    let generation = 0;
    let changed = () => {};
    const job: LoginJob = {
      profile: "login-1", runtime: "claude", state: "needs_code", url: "https://claude.com/cai/oauth/authorize",
      userCode: null, error: null, run: 1, startedAt: 1000, expiresAt: 2000, pool: true,
    };
    let opened = false;
    const logins = new PoolLogins({
      isPool: () => role, leftGen: () => generation, now: () => 1000, profile: () => undefined,
      newLogin: async () => ({ id: job.profile, job }), startLogin: async () => job,
      dropLogin: async () => true, cancel: () => true, job: () => job,
      pending: () => ({ created: "created-profile", error: null }), submitCode: async () => job,
      changes: (listener) => { changed = listener; return () => {}; },
      browserAvailable: () => true, browser: () => opened ? browser : null,
      openBrowser: async () => { opened = true; return browser; },
    });
    const reasons: string[] = [];
    try {
      assert.equal((await logins.start({ id: "active", runtime: "claude" })).browser_available, true);
      await assert.rejects(logins.openBrowser("foreign"), PoolLoginRefused);
      assert.throws(() => logins.browserForStream("active", generation), PoolLoginRefused);
      assert.equal(await logins.openBrowser("active"), browser);
      assert.equal((await logins.get("active")).browser_open, true);
      browser.watch({ changed() {}, ended: (reason) => reasons.push(reason) });
      browser.watch({ changed() {}, ended: (reason) => reasons.push(reason) });
      assert.deepEqual(reasons, ["replaced"]);
      if (state === "not_pool") {
        role = false;
        generation++;
        await logins.configured(undefined, generation, role);
        assert.throws(() => logins.browserForStream("active", 0), PoolLoginRefused);
        role = true;
      } else {
        job.state = state;
        changed();
      }
      assert.deepEqual(reasons, ["replaced", state === "failed" ? "error" : state]);
      assert.equal(disposed(), 1);
      assert.equal((await logins.get("active")).browser_open, false);
    } finally {
      await logins.close();
      browser.detach();
      tabs.close();
    }
  }
});

async function statusRequest(path: string, request: string) {
  const socket: Socket = createConnection(path);
  await once(socket, "connect");
  socket.write(request);
  const chunks = socket[Symbol.asyncIterator]();
  const read = async (): Promise<Buffer | null> => {
    const next = await chunks.next();
    return next.done ? null : Buffer.from(next.value);
  };
  let buffer = Buffer.alloc(0);
  let e = buffer.indexOf("\r\n\r\n");
  while (e < 0) {
    const chunk = await read();
    assert.ok(chunk, "server closed before the HTTP response head");
    buffer = Buffer.concat([buffer, chunk]);
    e = buffer.indexOf("\r\n\r\n");
  }
  return { socket, head: buffer.subarray(0, e).toString(), carry: buffer.subarray(e + 4), read };
}

test("status.sock upgrades the opened login, keeps input moving during a cursor query, and replaces the stream", { timeout: 5000 }, async () => {
  const firstView = new BrowserFixture();
  const cursor = Promise.withResolvers<unknown>();
  const pasted = Promise.withResolvers<unknown>();
  firstView.respond = (method, params) => {
    if (method === "Runtime.evaluate") return cursor.promise;
    if (method === "Input.insertText") pasted.resolve(params.text);
  };
  let views = 0;
  const { browser, tabs } = await poolFixture(() => views++ === 0 ? firstView : new BrowserFixture());
  const root = await mkdtemp(join(tmpdir(), "sf-pool-socket-"));
  const path = join(root, "status.sock");
  const clock = new Fibers("pool-browser-test");
  let opened = false;
  let pool = true;
  const job: LoginJob = { profile: "login-1", runtime: "claude", state: "needs_code", url: null, userCode: null, error: null, startedAt: 1, expiresAt: 1000, pool: true };
  const logins = new PoolLogins({
    isPool: () => pool, now: () => 1, profile: () => undefined, newLogin: async () => ({ id: job.profile, job }),
    startLogin: async () => job, dropLogin: async () => true, cancel: () => true, job: () => job,
    pending: () => ({ created: null, error: null }), submitCode: async () => job,
    browserAvailable: () => true, openBrowser: async () => { opened = true; return browser; },
    browser: () => opened ? browser : null,
  });
  const { server, close } = statusServer(() => { throw new Error("not a status read"); }, () => () => {}, clock, () => ({
    logins, state: async () => ({}), put: async () => ({}),
  }));
  const sockets = new Set<Socket>();
  const ask = async (request: string) => {
    const result = await statusRequest(path, request);
    sockets.add(result.socket);
    return result;
  };
  const upgrade = "GET /v1/pool/logins/active/browser/stream HTTP/1.1\r\nHost: station\r\nConnection: Upgrade\r\nUpgrade: monoid-pool-browser\r\n\r\n";
  try {
    server.listen(path);
    await once(server, "listening");
    await logins.start({ id: "active", runtime: "claude" });
    const unopened = await ask(upgrade);
    assert.match(unopened.head, /^HTTP\/1\.1 409 /);
    unopened.socket.destroy();
    const post = await ask("POST /v1/pool/logins/active/browser HTTP/1.1\r\nHost: station\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    assert.match(post.head, /^HTTP\/1\.1 200 /);
    post.socket.destroy();
    const old = await ask(upgrade);
    assert.match(old.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const first = poolBrowserRead(old.read, old.carry);
    assert.equal((await first.next())?.kind, Kind.tabs);
    const move = poolBrowserFrame(Kind.input, Buffer.from(JSON.stringify({ t: "pointer", kind: "move", x: 0.5, y: 0.5, buttons: 0 })));
    old.socket.write(Buffer.concat([move, move, poolBrowserFrame(Kind.paste, Buffer.from("fixture"))]));
    assert.equal(await pasted.promise, "fixture");
    assert.equal(firstView.sent.filter((call) => call.method === "Input.dispatchMouseEvent").length, 2);
    const cursorCalls = firstView.sent.filter((call) => call.method === "Runtime.evaluate");
    assert.equal(cursorCalls.length, 1);
    assert.equal(cursorCalls[0]?.params.timeout, 75);
    cursor.resolve({ result: { value: "default" } });
    const current = await ask(upgrade);
    assert.match(current.head, /^HTTP\/1\.1 101 Switching Protocols/);
    const replacement = poolBrowserRead(current.read, current.carry);
    for (let frame = await first.next(); ; frame = await first.next()) {
      assert.ok(frame);
      if (frame.kind === Kind.ended) {
        assert.deepEqual(JSON.parse(frame.payload.toString()), { reason: "replaced" });
        break;
      }
    }
    pool = false;
    await logins.configured(undefined, 0, false);
    for (let frame = await replacement.next(); ; frame = await replacement.next()) {
      assert.ok(frame);
      if (frame.kind === Kind.ended) {
        assert.deepEqual(JSON.parse(frame.payload.toString()), { reason: "not_pool" });
        break;
      }
    }
  } finally {
    cursor.resolve({});
    for (const socket of sockets) socket.destroy();
    close();
    await logins.close();
    await clock.close();
    browser.detach();
    tabs.close();
    await rm(root, { recursive: true, force: true });
  }
});
