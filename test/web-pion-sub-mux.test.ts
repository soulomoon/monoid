import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkerSubMux } from "../web/src/core/pion-sub-mux.ts";

function subscribe(mux: WorkerSubMux, client: number, localId: number, extra: Record<string, unknown> = {}): number {
  const out = mux.inbound(client, { id: localId, subscribe: { name: "chat", chat: "c1" }, ...extra });
  return out[out.length - 1]!.id as number;
}

test("WorkerSubMux routes a keep-unsubscribe's in-flight frames and its version word, then forgets it", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const core = subscribe(mux, 1, 7);
  assert.deepEqual(mux.inbound(1, { id: 7, unsubscribe: true, keep: true }), [{ id: core, unsubscribe: true, keep: true }]);

  // A delta already on its way, then the core's version word: both reach the tab under its own ID, in order.
  assert.deepEqual(mux.outbound({ id: core, delta: [{ op: "set" }] }), { client: 1, msg: { id: 7, delta: [{ op: "set" }] } });
  assert.deepEqual(mux.outbound({ id: core, v: "tok1" }), { client: 1, msg: { id: 7, v: "tok1" } });
  assert.equal(mux.routed, 0);
  // Anything later for it has no tab waiting.
  assert.equal(mux.outbound({ id: core, delta: [] }), undefined);
});

test("WorkerSubMux routes a keep-unsubscribe's null version (a topic that keeps nothing)", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const core = subscribe(mux, 1, 3);
  mux.inbound(1, { id: 3, unsubscribe: true, keep: true });
  assert.deepEqual(mux.outbound({ id: core, v: null }), { client: 1, msg: { id: 3, v: null } });
  assert.equal(mux.routed, 0);
  assert.equal(mux.outbound({ id: core, v: null }), undefined);
});

test("WorkerSubMux forgets a plain unsubscribe at once", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const a = subscribe(mux, 1, 1);
  const b = subscribe(mux, 1, 2);
  assert.deepEqual(mux.inbound(1, { id: 1, unsubscribe: true }), [{ id: a, unsubscribe: true }]);
  assert.deepEqual(mux.inbound(1, { id: 2, unsubscribe: true, keep: false }), [{ id: b, unsubscribe: true, keep: false }]);
  assert.equal(mux.routed, 0);
  assert.equal(mux.outbound({ id: a, v: "tok" }), undefined);
  assert.equal(mux.outbound({ id: b, delta: [] }), undefined);
  // Unsubscribing what is not subscribed sends nothing.
  assert.deepEqual(mux.inbound(1, { id: 1, unsubscribe: true }), []);
});

test("WorkerSubMux keeps two tabs' keep-unsubscribes and resubscribes of one local ID apart", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const t1 = subscribe(mux, 1, 1);
  const t2 = subscribe(mux, 2, 1);
  assert.notEqual(t1, t2);
  mux.inbound(1, { id: 1, unsubscribe: true, keep: true });
  mux.inbound(2, { id: 1, unsubscribe: true, keep: true });
  // Each tab asks again under the same local ID before its version word came.
  const t1b = subscribe(mux, 1, 1);
  const t2b = subscribe(mux, 2, 1);
  assert.equal(new Set([t1, t2, t1b, t2b]).size, 4);

  assert.deepEqual(mux.outbound({ id: t2, v: "tok2" }), { client: 2, msg: { id: 1, v: "tok2" } });
  assert.deepEqual(mux.outbound({ id: t1, v: "tok1" }), { client: 1, msg: { id: 1, v: "tok1" } });
  assert.deepEqual(mux.outbound({ id: t1b, value: 1 }), { client: 1, msg: { id: 1, value: 1 } });
  assert.deepEqual(mux.outbound({ id: t2b, value: 2 }), { client: 2, msg: { id: 1, value: 2 } });
  assert.equal(mux.routed, 2);
});

test("WorkerSubMux rewrites a subscription's `from` both ways within one tab and strips any other", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const base1 = subscribe(mux, 1, 10);
  const base2 = subscribe(mux, 2, 10);

  const asked = mux.inbound(1, { id: 11, subscribe: { name: "chat" }, from: 10 });
  assert.equal(asked.length, 1);
  const derived = asked[0]!.id as number;
  assert.equal(asked[0]!.from, base1);
  // A `from` the tab never subscribed (or not a number) never reaches the core.
  const stray = mux.inbound(1, { id: 12, subscribe: { name: "chat" }, from: 99 })[0]!;
  assert.equal("from" in stray, false);
  const odd = mux.inbound(1, { id: 13, subscribe: { name: "chat" }, from: "10" })[0]!;
  assert.equal("from" in odd, false);

  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base1 }), { client: 1, msg: { id: 11, delta: [], from: 10 } });
  // A `from` naming another tab's subscription, or nothing routed, is stripped.
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: base2 }), { client: 1, msg: { id: 11, delta: [] } });
  assert.deepEqual(mux.outbound({ id: derived, delta: [], from: 12345 }), { client: 1, msg: { id: 11, delta: [] } });
});

test("WorkerSubMux routes calls once and hands back a refused composer's picked files", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  const ok = mux.inbound(1, { id: 5, call: "chat.send" })[0]!.id as number;
  const refused = mux.inbound(1, { id: 6, call: "composer.add" }, [41, 42])[0]!.id as number;
  assert.deepEqual(mux.outbound({ id: ok, ok: true }), { client: 1, msg: { id: 5, ok: true } });
  assert.equal(mux.outbound({ id: ok, ok: true }), undefined);
  assert.deepEqual(mux.outbound({ id: refused, error: "no" }), { client: 1, msg: { id: 6, error: "no" }, release: [41, 42] });
  assert.equal(mux.routed, 0);
});

test("WorkerSubMux lets go of a tab's subscriptions, calls and keeping subscriptions as it disconnects", () => {
  const mux = new WorkerSubMux();
  mux.connect(1);
  mux.connect(2);
  const live = subscribe(mux, 1, 1);
  const kept = subscribe(mux, 1, 2);
  mux.inbound(1, { id: 2, unsubscribe: true, keep: true });
  const call = mux.inbound(1, { id: 3, call: "chat.send" })[0]!.id as number;
  const other = subscribe(mux, 2, 1);

  assert.deepEqual(mux.disconnect(1), [{ id: live, unsubscribe: true }]);
  for (const id of [live, kept, call]) assert.equal(mux.outbound({ id, v: "tok", ok: true }), undefined);
  assert.deepEqual(mux.outbound({ id: other, value: 0 }), { client: 2, msg: { id: 1, value: 0 } });
  assert.equal(mux.routed, 1);
  assert.deepEqual(mux.disconnect(1), []);
  // A replaced subscription is let go of before the one asked under its local ID.
  const again = mux.inbound(2, { id: 1, subscribe: { name: "chat" } });
  assert.deepEqual(again[0], { id: other, unsubscribe: true });
  assert.equal(again.length, 2);
});
