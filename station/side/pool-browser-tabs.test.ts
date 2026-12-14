// Pool tabs give frames on real headless Chromium after a switch or a close.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import dns from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { mock, test } from "node:test";
import { promisify } from "node:util";
import { connectCdp, type Cdp } from "../src/browser/cdp.ts";
import { servePoolBrowser } from "../src/browser/pool-browser-stream.ts";
import { PoolBrowserKind as Kind, type PoolBrowserTabs, poolBrowserFrame, poolBrowserRead } from "../src/browser/pool-browser-wire.ts";
import { PoolBrowser } from "../src/browser/pool-browser.ts";
import { jpegSize } from "../src/browser/view.ts";
import { wall } from "../src/ops/fibers.ts";
import { platform } from "../src/platform/index.ts";

const SITE = "pool-tab.test";
const FIT = { width: 640, height: 480, scale: 1 };
const binary = platform.browsers(process.env)[0];

test("a second pool tab and the first one again both give JPEG frames on real Chromium", {
  skip: binary === undefined && "no Chrome here",
  timeout: 30_000,
}, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "pool-browser-tabs-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const keyPath = join(profile, "fixture.key");
  const certPath = join(profile, "fixture.cert");
  try {
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
      "-out", certPath, "-days", "1", "-subj", `/CN=${SITE}`, "-addext", `subjectAltName=DNS:${SITE}`]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") { t.skip("no openssl here"); return; }
    throw e;
  }
  const cert = await readFile(certPath);
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");

  const page = (title: string, colour: string) =>
    `<!doctype html><title>${title}</title><body style="margin:0;background:${colour}"><h1>${title}</h1></body>`;
  const callback = createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(page("Sign in", "#e8f0ff")); });
  await new Promise<void>((resolve) => callback.listen(0, "127.0.0.1", resolve));
  t.after(() => { callback.close(); });
  const port = (callback.address() as AddressInfo).port;
  const site = createHttpsServer({ key: await readFile(keyPath), cert }, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(page("Magic link", "#fff3d6"));
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => { site.close(); });
  const sitePort = (site.address() as AddressInfo).port;
  // The tab's address is checked as public before it opens; Chromium itself maps the name to the fixture.
  mock.method(dns, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => { mock.restoreAll(); syncBuiltinESMExports(); });

  const chrome = spawn(binary!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking",
    "--no-first-run", "--no-default-browser-check", "--no-proxy-server", `--ignore-certificate-errors-spki-list=${pin}`,
    `--host-resolver-rules=MAP ${SITE} 127.0.0.1`, "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] });
  let connection: Cdp | undefined;
  let browser: PoolBrowser | undefined;
  try {
    const ws = await wall.within(8000, new Promise<string>((resolve, reject) => {
      let messages = "";
      chrome.stderr.on("data", (data) => {
        messages = (messages + data).slice(-8192);
        const address = /DevTools listening on (ws:\/\/[^\s]+)/.exec(messages)?.[1];
        if (address) resolve(address);
      });
      chrome.once("error", reject);
      chrome.once("exit", () => reject(new Error("Chromium exited before DevTools started")));
    }), "Chromium did not start DevTools");
    const connect = () => connectCdp(ws);
    connection = await connect();
    const { browserContextId } = await connection.send("Target.createBrowserContext", { disposeOnDetach: true });
    const guard = await connect();
    browser = new PoolBrowser({ cdp: guard, connect, context: browserContextId, callbackPort: port,
      now: wall.now, used() {}, dispose() {}, noteRequest() {}, noteNavigation() {} });
    const primary = await browser.start(`http://127.0.0.1:${port}/`);

    const frame = async (id: string, what: string) => {
      const view = await browser!.view(id, FIT);
      try {
        const picture = await wall.within(8000, view.next(), `${what} gave no frame`);
        assert.ok(picture !== null, `${what} ended without a frame`);
        const bytes = picture.data;
        assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8, `${what} gave no JPEG`);
        return bytes.byteLength;
      } finally {
        view.close();
      }
    };

    const first = await frame(primary, "the first tab");
    await browser.openTab(`https://${SITE}:${sitePort}/`, () => true);
    const { active, tabs } = browser.tabs();
    assert.equal(tabs.length, 2);
    assert.notEqual(active, primary);
    const second = await frame(active, "the second tab");
    browser.switchTab(primary);
    assert.equal(browser.tabs().active, primary);
    const back = await frame(primary, "the first tab after switching back");
    const closed = Promise.withResolvers<void>();
    browser.watch({ changed: () => { if (browser!.tabs().tabs.length === 1) closed.resolve(); }, ended() {} });
    await browser.closeTab(active);
    await wall.within(8000, closed.promise, "the second tab did not close");
    assert.deepEqual(browser.tabs().tabs.map((tab) => tab.id), [primary]);
    const { product } = await connection.send("Browser.getVersion");
    t.diagnostic(`${product}; JPEG frames: first tab ${first} B, second tab ${second} B, first tab again ${back} B; tabs after close 1`);

    const pool = browser;
    await t.test("closing the active second tab keeps the stream open and gives primary JPEG frames", async (t) => {
      const [client, server] = duplexPair();
      const serving = servePoolBrowser(server, Buffer.alloc(0), pool, () => true);
      const chunks = client[Symbol.asyncIterator]();
      const frames = poolBrowserRead(async () => {
        const next = await chunks.next();
        return next.done ? null : Buffer.from(next.value);
      }, Buffer.alloc(0));
      let snapshot: PoolBrowserTabs | undefined;
      const receive = async (what: string) => {
        const next = await wall.within(8000, frames.next(), `${what}: no stream frame`);
        assert.ok(next, `${what}: the stream closed`);
        assert.notEqual(next.kind, Kind.ended, next.payload.toString());
        if (next.kind === Kind.tabs) snapshot = JSON.parse(next.payload.toString());
        if (next.kind === Kind.frame) client.write(poolBrowserFrame(Kind.ack, Buffer.alloc(0)));
        return next;
      };
      const nextFrame = async (what: string, active: (tabs: PoolBrowserTabs) => boolean) => {
        for (;;) {
          const next = await receive(what);
          if (next.kind !== Kind.frame || !snapshot || !active(snapshot)) continue;
          assert.ok(jpegSize(next.payload), `${what}: expected a JPEG with dimensions`);
          return next.payload.length;
        }
      };
      const tabAction = (action: { action: "open"; url: string } | { action: "close"; tabId: string }) => {
        client.write(poolBrowserFrame(Kind.tab, Buffer.from(JSON.stringify(action))));
      };
      try {
        await nextFrame("primary tab", (tabs) => tabs.active === primary);
        tabAction({ action: "open", url: `https://${SITE}:${sitePort}/` });
        const childJpeg = await nextFrame("active second tab", (tabs) => tabs.tabs.length === 2 && tabs.active !== primary);
        const child = snapshot!.active;
        tabAction({ action: "close", tabId: child });
        const primaryJpeg = await nextFrame("primary tab after close", (tabs) => tabs.active === primary);
        while (snapshot?.tabs.length !== 1) await receive("one tab after close");
        assert.deepEqual(snapshot.tabs.map((tab) => tab.id), [primary]);
        assert.equal(snapshot.active, primary);
        assert.equal(client.destroyed, false);
        t.diagnostic(`${product}; active tab 2 JPEG ${childJpeg} B; close(tab 2); primary JPEG ${primaryJpeg} B; tabs 1; stream open`);
      } finally {
        client.destroy();
        server.destroy();
        await serving;
      }
    });
  } finally {
    browser?.close("cancelled");
    browser?.detach();
    connection?.close();
    if (chrome.pid !== undefined && chrome.exitCode === null && chrome.signalCode === null) {
      const exited = once(chrome, "exit");
      chrome.kill("SIGTERM");
      await exited;
    }
  }
});
