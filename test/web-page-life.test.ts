import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { CoreWorker } from "../web/src/mbui/core-worker.ts";
import { pageLife } from "../web/src/mbui/page-life.ts";

// Run the app's worker setup through its first start, before the host loads.
const core = readFileSync(new URL("../web/src/mbui/core.ts", import.meta.url), "utf8");
const setup = stripTypeScriptTypes(core.slice(0, core.indexOf("\nstartWorker();") + "\nstartWorker();".length)
  .replace(/^import .*$/gm, "").replaceAll("import.meta.url", JSON.stringify(import.meta.url)));

function page() {
  const window = new EventTarget(), document = new EventTarget();
  const events: unknown[] = [];
  const workers: Worker[] = [];
  let fail = false;
  class Worker {
    onmessage!: (data: unknown) => void;
    onerror!: (event: { message: string }) => void;
    constructor() {
      if (fail) throw new Error("worker unavailable");
      workers.push(this);
    }
    postMessage(message: unknown) { events.push(structuredClone(message)); }
    terminate() { events.push("terminate"); }
  }
  const app = runInNewContext(setup + "\nglobalThis.__mbcore", {
    BUILT_AT: 1, BETA: false, Error, URL, navigator: {}, document, Worker, CoreWorker, pageLife,
    addEventListener: window.addEventListener.bind(window), installWebReports() {}, handedOn: () => [],
    ErrorGate: class {}, DriveHeld: class { clear() { events.push("clear"); } },
    ScreenPeripherals: class { stop() { events.push("stop"); } fromCore() {} },
    ReferralClaimer: class { reset() { events.push("reset"); } heard() { return false; } },
    workerPage(worker: Worker, receive: (data: unknown) => void) { worker.onmessage = receive; return worker; },
    __mbhost: { post(_channel: string, json: string) { events.push(JSON.parse(json)); } },
  });
  events.length = 0;
  return {
    workers, events, app, fail: () => { fail = true; },
    hide: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted })),
    show: (persisted = true) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted })),
    freeze: () => document.dispatchEvent(new Event("freeze")), resume: () => document.dispatchEvent(new Event("resume")),
    hidden: () => document.dispatchEvent(new Event("visibilitychange")),
  };
}

for (const order of ["freeze", "cache", "resume first", "pageshow first"]) {
  test(`the app releases its worker and joins once when the page returns (${order})`, () => {
    const p = page();
    const old = p.workers[0]!;
    p.hidden();
    p.show();
    assert.deepEqual(p.events, []);
    if (order === "freeze" || order === "resume first") p.freeze();
    if (order !== "freeze") p.hide();
    if (order === "pageshow first") p.freeze();
    assert.deepEqual(p.events, ["stop", "terminate"]);
    p.app.start();
    p.show(false);
    if (order === "resume first") p.resume();
    if (order === "pageshow first") p.show();
    assert.equal(p.workers.length, 1);
    if (order === "freeze" || order === "pageshow first") p.resume();
    else p.show();
    p.resume();
    p.show();
    old.onerror({ message: "late" });
    old.onmessage({ fatal: "late" });
    old.onmessage({ rejoin: true });
    assert.equal(p.workers.length, 2);
    assert.deepEqual(p.events, ["stop", "terminate", "reset", { rejoin: true }, { join: true }]);
  });
}

test("ordinary navigation keeps the app's goodbye and does not restart the worker", () => {
  const p = page();
  p.hide(false);
  p.show(false);
  assert.deepEqual(p.events, ["stop", { bye: true }]);
  assert.equal(p.workers.length, 1);
});

test("a failed restart tells the app once and a stop during suspension cancels restart", () => {
  const p = page();
  p.freeze();
  p.fail();
  p.resume();
  p.resume();
  assert.deepEqual(p.events, ["stop", "terminate", { fatal: "worker unavailable" }]);
  const stopped = page();
  stopped.hide();
  stopped.app.stop();
  stopped.show();
  assert.equal(stopped.workers.length, 1);
  assert.ok(stopped.events.includes("clear"));
  assert.ok(!stopped.events.some((event) => typeof event === "object"));
});
