// Real Chromium and loopback HTTP/2 belong to the station side checks.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { constants, createSecureServer, type Http2ServerResponse } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { connectCdp, type Cdp } from "../src/browser/cdp.ts";
import { PoolBrowser } from "../src/browser/pool-browser.ts";
import { wall } from "../src/ops/fibers.ts";
import { platform } from "../src/platform/index.ts";

const CHUNKS = 64;
const SITE = "pool-fixture.test";
const binary = platform.browsers(process.env)[0];

function pageOfChunks(): string {
  return `<!doctype html><title>Pool HTTP/2 fixture</title><output id="result">loading</output><script>
    window.chunkCount = 0;
    function load(url) {
      return new Promise(resolve => {
        const script = document.createElement("script");
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        script.src = url;
        document.head.append(script);
      });
    }
    window.loaded = Promise.all([
      ...Array.from({length: ${CHUNKS}}, (_, i) => load("/chunk-" + i + ".js")),
      load("/failed.js")
    ]).then(results => {
      const passed = results.slice(0, -1).filter(Boolean).length;
      document.getElementById("result").textContent = passed + " chunks rendered";
      return { passed, executed: window.chunkCount, failed: !results.at(-1) };
    });
  </script>`;
}

const WORKER_FIXTURE = `
  async function verify(url, reply) {
    const policy = new Promise(resolve => addEventListener("securitypolicyviolation",
      event => resolve(event.effectiveDirective), {once:true}));
    const text = await fetch("data:text/plain,worker-ok").then(response => response.text());
    const socket = new WebSocket(url);
    socket.onerror = async () => reply([await policy, text]);
  }
`;

test("pool login loads a burst of HTTP/2 chunks, survives a failed resource and protects both worker types", {
  skip: binary === undefined && "no Chrome here",
  timeout: 30_000,
}, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "pool-browser-http2-"));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const keyPath = join(profile, "fixture.key");
  const certPath = join(profile, "fixture.cert");
  const openssl = promisify(execFile);
  try {
    await openssl("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
      "-out", certPath, "-days", "1", "-subj", `/CN=${SITE}`, "-addext", `subjectAltName=DNS:${SITE}`]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") { t.skip("no openssl here"); return; }
    throw e;
  }
  const key = await readFile(keyPath);
  const cert = await readFile(certPath);
  const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");

  let plaintextWebSocketHits = 0;
  const callback = createServer((_req, res) => res.end("callback"));
  callback.on("upgrade", (_req, socket) => {
    plaintextWebSocketHits++;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) => callback.listen(0, "127.0.0.1", resolve));
  t.after(() => { callback.close(); });
  const port = (callback.address() as AddressInfo).port;

  let failedStreams = 0;
  const chunks: Http2ServerResponse[] = [];
  const tls = createSecureServer({ key, cert }, (req, res) => {
    if (/^\/chunk-\d+\.js$/.test(req.url ?? "")) {
      chunks.push(res);
      if (chunks.length === CHUNKS) {
        for (const chunk of chunks) {
          chunk.setHeader("content-type", "application/javascript");
          chunk.end("window.chunkCount++;");
        }
      }
      return;
    }
    if (req.url === "/failed.js") {
      failedStreams++;
      res.stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    if (req.url === "/worker.js" || req.url === "/shared.js") {
      res.setHeader("content-type", "application/javascript");
      const entry = req.url === "/worker.js"
        ? `onmessage = event => verify(event.data, value => postMessage(value));`
        : `onconnect = event => { const port = event.ports[0]; port.onmessage = message => verify(message.data, value => port.postMessage(value)); };`;
      res.end(WORKER_FIXTURE + entry);
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(pageOfChunks());
  });
  await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
  t.after(() => { tls.close(); });
  const tlsPort = (tls.address() as AddressInfo).port;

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
    const chunkRequests = new Set<string>();
    const chunkBodies: string[] = [];
    guard.on((event) => {
      if (event.method === "Fetch.requestPaused" && /\/chunk-\d+\.js$/.test(event.params.request.url)) {
        chunkRequests.add(event.params.requestId);
      }
    });
    const send = guard.send.bind(guard);
    guard.send = (method, params, session) => {
      const body = (params as { requestId?: string } | undefined)?.requestId;
      if (method === "Fetch.getResponseBody" && body && chunkRequests.has(body)) chunkBodies.push(body);
      return send(method, params, session);
    };
    browser = new PoolBrowser({ cdp: guard, connect, context: browserContextId, callbackPort: port,
      now: wall.now, used() {}, dispose() {}, noteRequest() {}, noteNavigation() {} });
    const targetId = await browser.start(`http://127.0.0.1:${port}/`);
    const { sessionId } = await connection.send("Target.attachToTarget", { targetId, flatten: true });
    await connection.send("Page.enable", {}, sessionId);
    await connection.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId);
    const loaded = Promise.withResolvers<void>();
    const completedLoads = new Set<string>();
    let expectedLoad = "";
    const off = connection.on((event) => {
      if (event.sessionId !== sessionId || event.method !== "Page.lifecycleEvent" || event.params.name !== "load") return;
      completedLoads.add(event.params.loaderId);
      if (event.params.loaderId === expectedLoad) loaded.resolve();
    });
    try {
      const navigation = await connection.send("Page.navigate", { url: `https://${SITE}:${tlsPort}/` }, sessionId);
      assert.equal(navigation.errorText, undefined);
      expectedLoad = navigation.loaderId;
      if (completedLoads.has(expectedLoad)) loaded.resolve();
      await wall.within(8000, loaded.promise, "the HTTP/2 fixture did not finish loading");
    } finally {
      off();
    }
    const evaluate = async (expression: string) => {
      const answer = await connection!.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      assert.equal(answer.exceptionDetails, undefined, JSON.stringify(answer.exceptionDetails));
      return answer.result.value;
    };
    assert.deepEqual(await evaluate("window.loaded"), { passed: CHUNKS, executed: CHUNKS, failed: true });
    assert.equal(await evaluate("document.getElementById('result').textContent"), `${CHUNKS} chunks rendered`);
    assert.equal(chunks.length, CHUNKS);
    assert.equal(chunkRequests.size, CHUNKS);
    assert.deepEqual(chunkBodies, []);
    assert.ok(failedStreams > 0);

    const wsUrl = JSON.stringify(`ws://127.0.0.1:${port}/fixture`);
    const workers = await evaluate(`Promise.all([
      new Promise(resolve => {
        const worker = new Worker("/worker.js");
        worker.onmessage = event => { worker.terminate(); resolve(event.data); };
        worker.postMessage(${wsUrl});
      }),
      new Promise(resolve => {
        const worker = new SharedWorker("/shared.js");
        worker.port.onmessage = event => { worker.port.close(); resolve(event.data); };
        worker.port.postMessage(${wsUrl});
      })
    ])`);
    assert.deepEqual(workers, [["connect-src", "worker-ok"], ["connect-src", "worker-ok"]]);
    assert.equal(plaintextWebSocketHits, 0);
    assert.equal(browser.open, true);
    const { product } = await connection.send("Browser.getVersion");
    t.diagnostic(`${product}; HTTP/2 chunks ${chunks.length}/${CHUNKS}; failed streams ${failedStreams}; ordinary response body rewrites ${chunkBodies.length}; worker CSP 2/2; plaintext WebSocket hits ${plaintextWebSocketHits}`);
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
