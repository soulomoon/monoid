import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { previewFiles } from "../src/preview.ts";

const frameScript = previewFiles()["_stillfail/frame.html"]!.match(/<script>([\s\S]*?)<\/script>/)![1]!;

test("preview Back and Forward between anchors keep recording new links", async () => {
  const outer = new EventTarget();
  const inner = new EventTarget();
  const address = new URL("https://preview.example/guide");
  const anchor = (path: string) => {
    address.hash = new URL(path, address).hash;
    inner.dispatchEvent(new Event("hashchange"));
  };
  const child = Object.assign(new EventTarget(), {
    contentWindow: Object.assign(inner, { location: Object.assign(address, { replace: anchor }) }),
    contentDocument: { defaultView: inner },
  });
  const history: [string, boolean, boolean][] = [];
  const parent = {
    postMessage(m: { type: string; path: string; back: boolean; forward: boolean }) {
      if (m.type === "stillfail-preview-at") history.push([m.path, m.back, m.forward]);
    },
  };
  let report!: () => void;
  vm.runInNewContext(frameScript, {
    window: outer,
    parent,
    location: { search: "?path=/guide" },
    URLSearchParams,
    navigator: { serviceWorker: {
      addEventListener() {},
      async register() {},
      ready: Promise.resolve({ active: { postMessage() {} } }),
    } },
    document: {
      createElement: () => child,
      body: { append: () => child.dispatchEvent(new Event("load")) },
    },
    setInterval: (run: () => void) => { report = run; },
  });
  const message = (type: string, action?: string, ports: unknown[] = []) => {
    outer.dispatchEvent(Object.assign(new Event("message"), {
      source: parent, data: { type: `stillfail-preview-${type}`, action }, ports,
    }));
  };
  message("port", undefined, [{}]);
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(history.at(-1), ["/guide", false, false]);

  anchor("#one");
  report();
  anchor("#two");
  report();
  message("nav", "back");
  report();
  assert.deepEqual(history.at(-1), ["/guide#one", true, true]);
  message("nav", "forward");
  report();
  assert.deepEqual(history.at(-1), ["/guide#two", true, false]);

  message("nav", "back");
  report();
  anchor("#three");
  report();
  assert.deepEqual(history.at(-1), ["/guide#three", true, false]);
  message("nav", "back");
  report();
  assert.deepEqual(history.at(-1), ["/guide#one", true, true]);
});
