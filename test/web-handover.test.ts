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
