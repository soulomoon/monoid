import { test } from "node:test";
import assert from "node:assert/strict";
import { PreviewCache } from "../web/src/previewCache.ts";
import { attachPreviewFrame, bridge, type Asked, type Answer } from "../web/src/previewBridge.ts";

const asked = (extra: Partial<Asked> = {}): Asked => ({ id: 1, method: "GET", path: "/module.js?v=1", headers: [], body: null, ...extra });
const answer = (extra: Partial<Answer> = {}): Answer => ({ status: 200, headers: [["content-type", "text/javascript"], ["cache-control", "max-age=3600"], ["etag", '"v1"']], body: new TextEncoder().encode("export default 1"), ...extra });

function requestPreview(port: MessagePort, request: Asked): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let status = 0, body = "";
    const receive = ({ data }: MessageEvent) => {
      if (data.id !== request.id) return;
      if (data.head) status = data.head.status;
      if (data.chunk) body += new TextDecoder().decode(data.chunk);
      if (data.error || data.end) {
        port.removeEventListener("message", receive);
        if (data.error) reject(new Error(data.error));
        else resolve({ status, body });
      }
    };
    port.addEventListener("message", receive);
    port.start();
    port.postMessage(request);
  });
}

test("fresh static resources are reused without detaching cached bytes; keys include path and request headers", () => {
  const cache = new PreviewCache();
  cache.prepare(asked()).save(answer());
  const first = cache.prepare(asked()).fresh!;
  structuredClone(first.body, { transfer: [first.body.buffer] });
  assert.equal(first.body.length, 0);
  assert.equal(new TextDecoder().decode(cache.prepare(asked()).fresh!.body), "export default 1");
  assert.equal(cache.prepare(asked({ path: "/module.js?v=2" })).fresh, undefined);
  assert.equal(cache.prepare(asked({ headers: [["accept", "text/css"]] })).fresh, undefined);
  assert.equal(new PreviewCache().prepare(asked()).fresh, undefined);
});

test("no-cache resources revalidate with ETag, and 304 restores the body and updates response policy", () => {
  const cache = new PreviewCache();
  cache.prepare(asked()).save(answer({ headers: [["content-type", "text/javascript"], ["cache-control", "no-cache"], ["etag", '"v1"']] }));
  const pending = cache.prepare(asked());
  assert.equal(pending.fresh, undefined);
  assert.equal(new Headers(pending.headers).get("if-none-match"), '"v1"');
  const restored = pending.revalidated({ status: 304, headers: [["cache-control", "max-age=600"]] })!;
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, answer().body);
  pending.save(restored);
  assert.ok(cache.prepare(asked()).fresh);
});

test("reload re-fetches, no-store and explicit conditionals/ranges bypass, old upstream ages are respected", () => {
  const cache = new PreviewCache();
  cache.prepare(asked()).save(answer());
  for (const request of [asked({ cache: "reload" }), asked({ cache: "no-store" }), asked({ headers: [["range", "bytes=0-3"]] }), asked({ headers: [["cookie", "session=a"]] })]) {
    const pending = cache.prepare(request);
    assert.equal(pending.fresh, undefined);
    assert.equal(new Headers(pending.headers).has("if-none-match"), false);
  }
  const explicit = cache.prepare(asked({ headers: [["if-none-match", '"custom"']] }));
  assert.equal(explicit.revalidated({ status: 304, headers: [] }), undefined);
  cache.prepare(asked({ cache: "reload" })).save(answer({ headers: [...answer().headers, ["age", "3601"]] }));
  assert.equal(cache.prepare(asked()).fresh, undefined);
});

test("dynamic, no-store, wildcard Vary, cookies, and oversized answers are not cached", () => {
  for (const response of [
    answer({ headers: [["content-type", "application/json"], ["cache-control", "max-age=600"]] }),
    answer({ headers: [...answer().headers.filter(([k]) => k !== "cache-control"), ["cache-control", "no-store"]] }),
    answer({ headers: [...answer().headers, ["vary", "*"]] }),
    answer({ headers: [...answer().headers, ["set-cookie", "session=a"]] }),
    answer({ body: new Uint8Array(4 * 1024 * 1024 + 1) }),
  ]) {
    const cache = new PreviewCache(); cache.prepare(asked()).save(response);
    assert.equal(cache.prepare(asked()).fresh, undefined);
    assert.equal(new Headers(cache.prepare(asked()).headers).has("if-none-match"), false);
  }
});

test("mutations clear cached resources and prevent older in-flight requests from repopulating them", () => {
  const cache = new PreviewCache();
  cache.prepare(asked()).save(answer());
  const pending = cache.prepare(asked({ cache: "reload" }));
  cache.prepare(asked({ method: "POST", path: "/update" }));
  pending.save(answer());
  assert.equal(cache.prepare(asked()).fresh, undefined);
});

test("an older response cannot discard the asset fetched after a mutation", () => {
  const cache = new PreviewCache();
  const older = cache.prepare(asked());
  cache.prepare(asked({ method: "POST", path: "/update" }));
  const newer = answer({ body: new TextEncoder().encode("export default 2") });
  cache.prepare(asked()).save(newer);
  older.discard();
  assert.deepEqual(cache.prepare(asked()).fresh?.body, newer.body);
});

const uncachedReads = [{ method: "HEAD" }, { cache: "no-store" }] satisfies Partial<Asked>[];

test("a HEAD or no-store read invalidates the saved asset and leaves the next GET to fetch it", () => {
  for (const options of uncachedReads) {
    const cache = new PreviewCache();
    cache.prepare(asked()).save(answer());
    const request = cache.prepare(asked(options));
    request.discard();
    request.save(answer());
    request.finish();
    assert.equal(cache.prepare(asked()).fresh, undefined, JSON.stringify(options));
  }
});

test("a late HEAD or no-store read cannot discard a newer reload's asset", () => {
  for (const options of uncachedReads) {
    const cache = new PreviewCache();
    cache.prepare(asked()).save(answer());
    const older = cache.prepare(asked(options));
    const newer = answer({ body: new TextEncoder().encode("export default 2") });
    cache.prepare(asked({ cache: "reload" })).save(newer);
    older.discard();
    older.finish();
    assert.deepEqual(cache.prepare(asked()).fresh?.body, newer.body, JSON.stringify(options));
  }
});

test("entry and byte budgets evict resources", () => {
  const cache = new PreviewCache();
  for (let i = 0; i < 257; i++) cache.prepare(asked({ path: `/${i}.js` })).save(answer());
  assert.equal(cache.prepare(asked({ path: "/0.js" })).fresh, undefined);
  cache.clear();
  for (let i = 0; i < 9; i++) cache.prepare(asked({ path: `/${i}.js` })).save(answer({ body: new Uint8Array(4 * 1024 * 1024) }));
  assert.equal(cache.prepare(asked({ path: "/0.js" })).fresh, undefined);
  assert.ok(cache.prepare(asked({ path: "/8.js" })).fresh);
});

test("the real message bridge streams once, reuses immutable bytes, revalidates source, and fetches changed source", async () => {
  const { port1, port2 } = new MessageChannel();
  let calls = 0, version = 1;
  const stop = bridge(port1, { station: "s", service: 1234, streams: true, call: async (_name, params, _bytes, progress) => {
    calls++;
    const p = params as { path: string; headers: [string, string][] };
    const etag = `"${version}"`;
    const unchanged = new Headers(p.headers).get("if-none-match") === etag;
    progress!({ head: { status: unchanged ? 304 : 200, headers: [["content-type", "text/javascript"], ["cache-control", p.path === "/dep.js" ? "max-age=3600, immutable" : "no-cache"], ["etag", etag]] } });
    if (!unchanged) progress!({ chunk: true }, new TextEncoder().encode(`export default ${version}`));
    return { value: null };
  } });
  const get = (id: number, path: string) => requestPreview(port2, asked({ id, path }));
  try {
    assert.deepEqual(await get(1, "/dep.js"), { status: 200, body: "export default 1" });
    assert.deepEqual(await get(2, "/dep.js"), { status: 200, body: "export default 1" });
    assert.equal(calls, 1);
    await get(3, "/src.js");
    assert.deepEqual(await get(4, "/src.js"), { status: 200, body: "export default 1" });
    assert.equal(calls, 3);
    version++;
    assert.deepEqual(await get(5, "/src.js"), { status: 200, body: "export default 2" });
  } finally { stop(); port2.close(); }
});

test("explicit preconditions on a preview resource are checked against the service's current version", async (t) => {
  const lastModified = "Tue, 01 Dec 2026 10:00:00 GMT";
  const { port1, port2 } = new MessageChannel();
  let changed = false;
  let calls = 0;
  const stop = bridge(port1, { station: "s", service: 1234, streams: true, call: async (_name, params, _bytes, progress) => {
    calls++;
    const headers = new Headers((params as { headers: [string, string][] }).headers);
    assert.ok(headers.get("if-match") === '"v1"' || headers.get("if-unmodified-since") === lastModified);
    const response = answer();
    progress!({ head: { status: changed ? 412 : 200, headers: response.headers } });
    if (!changed) progress!({ chunk: true }, response.body);
    return { value: null };
  } });
  t.after(() => { stop(); port2.close(); });
  const preconditions: [string, string][] = [["If-Match", '"v1"'], ["If-Unmodified-Since", lastModified]];
  for (const [i, header] of preconditions.entries()) {
    changed = false;
    assert.equal((await requestPreview(port2, asked({ id: i * 2 + 1, headers: [header] }))).status, 200);
    changed = true;
    assert.deepEqual(await requestPreview(port2, asked({ id: i * 2 + 2, headers: [header] })), { status: 412, body: "" });
  }
  assert.equal(calls, 4);
});

test("a slow preview response cannot replace the asset from a newer reload", async () => {
  const { port1, port2 } = new MessageChannel();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const stop = bridge(port1, { station: "s", service: 1234, streams: true, call: async (_name, _params, _bytes, progress) => {
    const version = ++calls;
    if (version === 1) {
      started.resolve();
      await release.promise;
    }
    progress!({ head: { status: 200, headers: answer().headers } });
    progress!({ chunk: true }, new TextEncoder().encode(`export default ${version}`));
    return { value: null };
  } });
  try {
    const older = requestPreview(port2, asked());
    await started.promise;
    assert.deepEqual(await requestPreview(port2, asked({ id: 2, cache: "reload" })), { status: 200, body: "export default 2" });
    release.resolve();
    assert.deepEqual(await older, { status: 200, body: "export default 1" });
    assert.deepEqual(await requestPreview(port2, asked({ id: 3 })), { status: 200, body: "export default 2" });
    assert.equal(calls, 2);
  } finally {
    release.resolve();
    stop();
    port2.close();
  }
});

test("a reloaded preview frame stops the old bridge and starts a new one", async (t) => {
  const messages = new EventTarget();
  const ports: MessagePort[] = [];
  const origin = "https://preview.example";
  const nonce = "test-frame";
  const frame = {
    postMessage(_message: unknown, _origin: string, [port]: Transferable[]) {
      assert.ok(port instanceof MessagePort);
      ports.push(port);
    },
  };
  let requestStarted = Promise.withResolvers<AbortSignal>();
  const disconnect = attachPreviewFrame(() => frame, origin, nonce, {
    station: "s",
    service: 1234,
    call: (_operation, _params, _bytes, _progress, signal) => {
      assert.ok(signal);
      requestStarted.resolve(signal);
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ value: null }), { once: true }));
    },
  }, messages);
  t.after(() => {
    disconnect();
    for (const port of ports) port.close();
  });
  const ready = () => messages.dispatchEvent(Object.assign(new Event("message"), {
    source: frame,
    origin,
    data: { type: "stillfail-preview-ready", nonce, streams: true },
  }));
  ready();
  ports[0]!.postMessage(asked());
  const old = await requestStarted.promise;
  assert.equal(old.aborted, false);
  ready();
  assert.equal(old.aborted, true);
  requestStarted = Promise.withResolvers<AbortSignal>();
  ports[1]!.postMessage(asked());
  const current = await requestStarted.promise;
  assert.equal(current.aborted, false);
  disconnect();
  assert.equal(current.aborted, true);
});
