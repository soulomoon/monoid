import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

function page() {
  const window = new EventTarget(), document = new EventTarget();
  const channels: Channel[] = [];
  class Channel {
    name: string;
    replies: unknown[] = [];
    closed = false;
    onmessage?: (event: { data: unknown }) => void;
    constructor(name: string) { this.name = name; channels.push(this); }
    postMessage(data: unknown) { this.replies.push(structuredClone(data)); }
    close() { this.closed = true; }
  }
  const received: unknown[] = [], sent: unknown[] = [];
  const worker = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: (data: unknown) => sent.push(data), terminate() {},
  };
  const source = readFileSync(new URL("../web/src/core/worker-page.ts", import.meta.url), "utf8");
  const port = runInNewContext(stripTypeScriptTypes(source.replace(/^import .*$/gm, "").replaceAll("export ", ""))
    + "\nworkerPage(worker, receive)", {
    worker, receive: (data: unknown) => received.push(data), BUILT_AT: 7, BroadcastChannel: Channel, document,
    addEventListener: window.addEventListener.bind(window), AbortController,
  });
  return {
    port, sent, received, channels, say: (data: unknown) => worker.onmessage?.({ data }),
    hide: () => window.dispatchEvent(new Event("pagehide")), show: () => window.dispatchEvent(new Event("pageshow")),
    freeze: () => document.dispatchEvent(new Event("freeze")), resume: () => document.dispatchEvent(new Event("resume")),
  };
}

test("the worker's page answers only the small probe and keeps internal messages out of the app", () => {
  const p = page();
  p.port.postMessage({ join: true });
  assert.deepEqual(p.sent, [{ join: true }]);
  assert.equal(p.channels.length, 0);
  p.say({ coreHolder: "mine" });
  const channel = p.channels[0]!;
  assert.equal(channel.name, "stillfail-page-7-mine");
  channel.onmessage!({ data: { reply: "other" } });
  channel.onmessage!({ data: { ask: { value: "ignored" } } });
  channel.onmessage!({ data: { ask: "once" } });
  assert.deepEqual(channel.replies, [{ reply: "once" }]);
  const message = { bytes: Uint8Array.of(1), value: 1 };
  p.say(message);
  p.say({ rejoin: true });
  assert.deepEqual(p.received, [message, { rejoin: true }]);
  assert.equal(p.received[0], message);
});

test("a page in the back/forward cache answers only after both resume and pageshow", () => {
  const p = page();
  p.hide();
  p.say({ coreHolder: "mine" });
  p.freeze();
  p.resume();
  assert.equal(p.channels.length, 0);
  p.show();
  const before = p.channels[0]!;
  const ask = before.onmessage!;
  p.freeze();
  assert.equal(before.closed, true);
  ask({ data: { ask: "stale" } });
  assert.deepEqual(before.replies, []);
  p.resume();
  p.show();
  assert.equal(p.channels.length, 2);
  p.channels[1]!.onmessage!({ data: { ask: "again" } });
  assert.deepEqual(p.channels[1]!.replies, [{ reply: "again" }]);
  p.hide();
  assert.equal(p.channels[1]!.closed, true);
});

for (const end of ["terminate", "fatal", "retired"]) {
  test(`a page cannot answer for an old worker after ${end}`, () => {
    const p = page();
    p.say({ coreHolder: "old" });
    if (end === "terminate") p.port.terminate();
    else p.say({ [end]: true });
    p.hide();
    p.show();
    p.say({ coreHolder: "late" });
    assert.equal(p.channels.length, 1);
    assert.equal(p.channels[0]!.closed, true);
    assert.deepEqual(p.received, end === "terminate" ? [] : [{ [end]: true }]);
  });
}
