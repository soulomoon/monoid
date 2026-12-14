import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { previewFiles } from "../src/preview.ts";

const script = previewFiles()["_stillfail/sw.js"]!;
const origin = "https://preview.example";

class Port {
  other?: Port;
  onmessage?: (event: { data: unknown }) => void;
  closed = false;

  postMessage(data: unknown): void {
    if (!this.closed && !this.other?.closed) this.other?.onmessage?.({ data });
  }

  close(): void {
    this.closed = true;
  }
}

function previewRequest(signal: AbortSignal) {
  let forward!: (port: Port) => void;
  const sent = new Promise<Port>((resolve) => { forward = resolve; });
  const cancelled: unknown[] = [];
  let forwarded = false;
  let onFetch: ((event: {
    request: Request;
    respondWith(p: Promise<Response>): void;
  }) => void) | undefined;
  const frame = {
    url: origin + "/_stillfail/frame?n=one",
    postMessage(_message: unknown, [port]: Port[]) {
      forwarded = true;
      port!.onmessage = ({ data }) => cancelled.push(data);
      forward(port!);
    },
  };
  vm.runInNewContext(script, {
    self: {
      addEventListener(name: string, handler: typeof onFetch) { if (name === "fetch") onFetch = handler; },
      clients: { matchAll: async () => [frame] },
    },
    location: { origin }, URL, Headers, Response, ReadableStream, Blob, TextEncoder, TextDecoder,
    MessageChannel: class {
      port1 = new Port();
      port2 = new Port();
      constructor() {
        this.port1.other = this.port2;
        this.port2.other = this.port1;
      }
    },
  });
  let response!: Promise<Response>;
  onFetch!({
    request: new Request(origin + "/stream", { signal }),
    respondWith(p) { response = p; },
  });
  return { sent, cancelled, response, forwarded: () => forwarded };
}

test("aborting a preview fetch before headers cancels the relay and settles the worker response", async () => {
  const controller = new AbortController();
  const request = previewRequest(controller.signal);
  let failure: unknown;
  void request.response.catch((error) => { failure = error; });
  const port = await request.sent;
  controller.abort();
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(request.cancelled.map((item) => JSON.stringify(item)), ['{"cancel":true}']);
  assert.equal(failure, controller.signal.reason);
  assert.equal(port.other?.closed, true);
});

test("a preview request that is already aborted never asks the frame for a response", async () => {
  const controller = new AbortController();
  controller.abort();
  const request = previewRequest(controller.signal);
  let failure: unknown;
  void request.response.catch((error) => { failure = error; });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(request.forwarded(), false);
  assert.equal(failure, controller.signal.reason);
});

test("aborting after preview headers errors the response stream and closes the relay", async () => {
  const controller = new AbortController();
  const request = previewRequest(controller.signal);
  const port = await request.sent;
  port.postMessage({ head: { status: 200, headers: [] } });
  const response = await request.response;
  const next = response.body!.getReader().read();
  controller.abort();
  await assert.rejects(next, { name: "AbortError" });
  assert.deepEqual(request.cancelled.map((item) => JSON.stringify(item)), ['{"cancel":true}']);
  assert.equal(port.other?.closed, true);
});

test("a finished preview stream closes its relay without forwarding a later abort", async () => {
  const controller = new AbortController();
  const request = previewRequest(controller.signal);
  const port = await request.sent;
  port.postMessage({ head: { status: 200, headers: [] } });
  port.postMessage({ chunk: new TextEncoder().encode("preview") });
  port.postMessage({ end: true });
  assert.equal(await (await request.response).text(), "preview");
  assert.equal(port.other?.closed, true);
  controller.abort();
  assert.deepEqual(request.cancelled, []);
});
