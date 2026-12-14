import assert from "node:assert/strict";
import test from "node:test";

class Storage {
  #m = new Map<string, string>();
  getItem(k: string) { return this.#m.has(k) ? this.#m.get(k)! : null; }
  setItem(k: string, v: string) { this.#m.set(k, String(v)); }
  removeItem(k: string) { this.#m.delete(k); }
}
(globalThis as unknown as { localStorage?: Storage }).localStorage = new Storage();
const { Handover, HANDOVER } = await import("../web/src/mbui/handover.ts");
const { handedOn } = await import("../web/src/login/handed.ts");

const lin = { sub: "s1", email: "lin@example.com", name: "Lin", picture: "", access: "a1", refresh: "r1", accessExpires: 1 };
const alice = { sub: "s2", email: "alice@example.com", name: "Alice", picture: "", access: "a2", refresh: "r2", accessExpires: 2 };
const put = (list: unknown[]) => localStorage.setItem("stillfail.signedIn", JSON.stringify(list));

test("the accounts stay until the core answers it kept them", async () => {
  put([lin]);
  const h = new Handover();
  const posted: unknown[] = [];
  let done = false;
  const wait = h.start((m) => posted.push(m)).then(() => { done = true; });
  assert.deepEqual(posted, [{ id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  await Promise.resolve();
  assert.equal(done, false);
  assert.deepEqual(handedOn(), [lin]);
  h.answered(false);
  await wait;
  assert.deepEqual(handedOn(), []);
});

test("a worker that fails first ends the wait and leaves the accounts for the next, which hands them again", async () => {
  put([lin]);
  const h = new Handover();
  const first: unknown[] = [];
  const wait = h.start((m) => first.push(m));
  h.gone();
  await wait;
  assert.deepEqual(handedOn(), [lin]);
  const again: unknown[] = [];
  const next = h.start((m) => again.push(m));
  assert.equal(again.length, 1);
  h.answered(true);
  await next;
  assert.deepEqual(handedOn(), [lin], "an error keeps them");
  const last = h.start(() => undefined);
  h.answered(false);
  await last;
  assert.deepEqual(handedOn(), []);
});

test("an account signed in while the core took the others stays for the next", async () => {
  put([lin]);
  const h = new Handover();
  const wait = h.start(() => undefined);
  put([{ ...lin, refresh: "r1b" }, alice]);
  h.answered(false);
  await wait;
  assert.deepEqual(handedOn(), [{ ...lin, refresh: "r1b" }, alice]);
  put([]);
});

test("nothing handed: no call, no wait", async () => {
  localStorage.removeItem("stillfail.signedIn");
  const posted: unknown[] = [];
  await new Handover().start((m) => posted.push(m));
  assert.equal(posted.length, 0);
});

test("unreadable handover storage does not stop a page from starting its core", async (t) => {
  t.mock.method(localStorage, "getItem", () => { throw new DOMException("denied", "SecurityError"); });
  const posted: unknown[] = [];
  await new Handover().start((message) => posted.push(message));
  assert.deepEqual(posted, []);
});

test("a successful handover ends the wait even if clearing its storage is refused", async (t) => {
  put([lin]);
  const h = new Handover();
  const done = h.start(() => undefined);
  const refused = t.mock.method(localStorage, "removeItem", () => { throw new DOMException("denied", "SecurityError"); });
  h.answered(false);
  await done;
  assert.deepEqual(handedOn(), [lin]);
  refused.mock.restore();
  put([]);
});

const { CoreWorker } = await import("../web/src/mbui/core-worker.ts");

class FakeWorker {
  posted: unknown[] = [];
  terminated = false;
  postMessage(m: unknown) { this.posted.push(m); }
  terminate() { this.terminated = true; }
}

test("another tab's worker taking the core over while the accounts wait: handed again, and kept once it answers", async () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const w = cores.start(() => new FakeWorker())!;
  assert.equal(w.posted.length, 1);
  let done = false;
  const wait = cores.handOver.then(() => { done = true; });
  assert.equal(cores.heard({ rejoin: true }, w), false, "the app hears the rejoin too");
  assert.deepEqual(w.posted, [{ id: HANDOVER, call: "migrate", params: { accounts: [lin] } }, { id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(cores.heard({ id: HANDOVER, result: null }, w), true);
  await wait;
  assert.deepEqual(handedOn(), []);
  // (answered: a later rejoin hands nothing)
  cores.heard({ rejoin: true }, w);
  assert.equal(w.posted.length, 2);
});

test("a page shown again from the back/forward cache with the accounts still waiting hands them again", () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const w = cores.start(() => new FakeWorker())!;
  cores.rejoined();
  assert.deepEqual(w.posted, [
    { id: HANDOVER, call: "migrate", params: { accounts: [lin] } },
    { join: true },
    { id: HANDOVER, call: "migrate", params: { accounts: [lin] } },
  ]);
  cores.stop();
  assert.deepEqual(w.posted.at(-1), { bye: true });
  put([]);
});

test("a page shown again from the back/forward cache with no waiting accounts still sends join to trigger auth sync", () => {
  put([]);
  const cores = new CoreWorker<FakeWorker>();
  const w = cores.start(() => new FakeWorker())!;
  assert.deepEqual(w.posted, []);
  cores.rejoined();
  assert.deepEqual(w.posted, [{ join: true }]);
  cores.stop();
  assert.deepEqual(w.posted.at(-1), { bye: true });
});

test("a worker that ends before the host is there is let go of: the next start makes another, handed the accounts again", async () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const first = cores.start(() => new FakeWorker())!;
  const wait = cores.handOver;
  assert.equal(cores.start(() => new FakeWorker()), null, "one runs: none made");
  cores.heard({ fatal: "core failed to start" }, first);
  await wait;
  assert.equal(first.terminated, true);
  assert.equal(cores.current, null);
  const next = cores.start(() => new FakeWorker())!;
  assert.notEqual(next, first);
  assert.deepEqual(next.posted, [{ id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  // (a worker that failed to load, its error event: the same)
  const pending = cores.handOver;
  cores.ended(next);
  await pending;
  assert.equal(cores.current, null);
  assert.deepEqual(handedOn(), [lin]);
  // (a fatal from a worker let go of before changes nothing of the one now)
  const third = cores.start(() => new FakeWorker())!;
  let thirdDone = false;
  void cores.handOver.then(() => { thirdDone = true; });
  cores.heard({ fatal: "late" }, first);
  await Promise.resolve();
  assert.equal(cores.current, third);
  assert.equal(third.terminated, false);
  assert.equal(thirdDone, false, "the wait for the one now ended by another's fatal");
  cores.stop();
  put([]);
});

test("a suspended worker keeps the same handover and ignores old replies across replacements", async () => {
  put([lin]);
  const cores = new CoreWorker<FakeWorker>();
  const made: FakeWorker[] = [];
  const make = () => { const w = new FakeWorker(); made.push(w); return w; };
  const first = cores.start(make)!;
  const wait = cores.handOver;
  let done = false;
  void wait.then(() => { done = true; });
  first.postMessage({ id: 4, call: "send" });
  cores.suspend();
  assert.equal(first.terminated, true);
  assert.equal(cores.current, null);
  assert.equal(cores.start(make), null);
  assert.equal(made.length, 1);
  assert.ok(cores.heard({ id: HANDOVER }, first));
  put([lin, alice]);
  const order: string[] = [];
  cores.resume(() => {
    order.push("rejoin");
    assert.deepEqual(made[1]!.posted, []);
  });
  const second = made[1]!;
  cores.resume(() => order.push("duplicate"));
  assert.deepEqual(order, ["rejoin"]);
  assert.equal(made.length, 2);
  assert.equal(cores.handOver, wait);
  assert.deepEqual(second.posted, [{ join: true }, { id: HANDOVER, call: "migrate", params: { accounts: [lin] } }]);
  for (const stale of [{ id: HANDOVER }, { fatal: "old" }, { rejoin: true }, { id: 4, ok: true }]) {
    assert.equal(cores.heard(stale, first), true);
  }
  cores.ended(first);
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(cores.current, second);
  assert.deepEqual(handedOn(), [lin, alice]);
  cores.heard({ id: HANDOVER }, second);
  await wait;
  assert.deepEqual(handedOn(), [alice]);
  cores.suspend();
  cores.resume(() => {});
  assert.deepEqual(made[2]!.posted, [{ join: true }]);
  assert.equal(cores.handOver, wait);
  cores.stop();
  put([]);
});

for (const reason of ["never started", "failed", "stopped", "constructor threw"]) {
  test(`resume leaves no worker running (${reason})`, async () => {
    put([lin]);
    const cores = new CoreWorker<FakeWorker>();
    let calls = 0;
    const make = () => {
      if (++calls > 1) throw new Error("cannot construct worker");
      return new FakeWorker();
    };
    if (reason !== "never started") cores.start(make);
    const wait = cores.handOver;
    if (reason === "failed") cores.ended(cores.current!);
    cores.suspend();
    if (reason === "stopped") cores.stop();
    const resume = () => cores.resume(() => assert.fail("no worker to join"));
    if (reason === "constructor threw") assert.throws(resume, /cannot construct/);
    resume();
    await wait;
    assert.equal(cores.current, null);
    assert.equal(calls, reason === "never started" ? 0 : reason === "constructor threw" ? 2 : 1);
    assert.deepEqual(handedOn(), [lin]);
    assert.ok(cores.start(() => new FakeWorker()));
    cores.stop();
    put([]);
  });
}
