import assert from "node:assert/strict";
import test from "node:test";
import { PUSH_RETRY_DELAYS_MS, PushSubscriber } from "../web/src/mbui/push.ts";

const settled = () => new Promise<void>((done) => setImmediate(done));

function ways(opts: { allowed?: boolean } = {}) {
  let online: (() => void) | null = null;
  const given: string[] = [];
  let keyFails = 0, subFails = 0, keys = 0;
  const w = {
    allowed: () => opts.allowed ?? true,
    key: async () => { keys++; if (keyFails > 0) { keyFails--; throw new TypeError("Failed to fetch"); } return "AQID"; },
    subscribe: async (key: Uint8Array) => { if (subFails > 0) { subFails--; throw new Error("AbortError"); } return { endpoint: "https://push.example/1", keys: { k: Array.from(key).join() } }; },
    give: (t: string) => given.push(t),
    onOnline: (f: () => void) => { online = f; },
  };
  return { w, given, online: () => online!(), failKey: (n: number) => { keyFails = n; }, failSub: (n: number) => { subFails = n; }, keys: () => keys };
}

test("a first subscription that failed for the network is made again as the browser is back online", async () => {
  const t = ways();
  t.failKey(1);
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  assert.equal(p.waiting, true);
  assert.deepEqual(t.given, []);
  t.online();
  await settled();
  assert.equal(p.waiting, false);
  assert.deepEqual(t.given, [JSON.stringify({ endpoint: "https://push.example/1", keys: { k: "1,2,3" } })]);
});

test("the push service refusing for a moment is tried again online too, once", async () => {
  const t = ways();
  t.failSub(1);
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  assert.equal(p.waiting, true);
  t.online();
  await settled();
  assert.equal(t.given.length, 1);
  const before = t.keys();
  t.online();
  await settled();
  assert.equal(t.keys(), before, "online again with nothing waiting asks nothing");
});

test("coming back online before the request fails still retries the subscription", async () => {
  const t = ways();
  const firstKey = Promise.withResolvers<string>();
  let requests = 0;
  const p = new PushSubscriber({ ...t.w, key: () => ++requests === 1 ? firstKey.promise : t.w.key() });
  const first = p.subscribe();
  t.online();
  t.online();
  assert.equal(requests, 1, "the first request is still running");
  firstKey.reject(new TypeError("Failed to fetch"));
  await first;
  await settled();
  assert.equal(requests, 2);
  assert.equal(p.waiting, false);
  assert.equal(t.given.length, 1);
});

test("coming back online during a successful subscription does not start another request", async () => {
  const t = ways();
  const key = Promise.withResolvers<string>();
  const p = new PushSubscriber({ ...t.w, key: () => key.promise });
  const first = p.subscribe();
  t.online();
  key.resolve("AQID");
  await first;
  await settled();
  assert.equal(t.given.length, 1);
});

test("not allowed to notify: nothing asked, nothing waiting", async () => {
  const t = ways({ allowed: false });
  const p = new PushSubscriber(t.w);
  await p.subscribe();
  t.online();
  assert.equal(p.waiting, false);
  assert.equal(t.keys(), 0);
});

test("transient 503 while online retries with bounded backoff and recovers without reload", async () => {
  const t = ways();
  let nulls = 2;
  const scheduled: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const p = new PushSubscriber({
    ...t.w,
    key: async () => {
      if (nulls > 0) {
        nulls--;
        return null;
      }
      return t.w.key();
    },
    schedule: (fn, ms) => {
      const item = { ms, fn, cancelled: false };
      scheduled.push(item);
      return () => { item.cancelled = true; };
    },
  });
  await p.subscribe();
  assert.equal(p.waiting, true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.ms, PUSH_RETRY_DELAYS_MS[0]);

  scheduled[0]!.fn();
  await settled();
  assert.equal(p.waiting, true);
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1]!.ms, PUSH_RETRY_DELAYS_MS[1]);

  scheduled[1]!.fn();
  await settled();
  assert.equal(p.waiting, false);
  assert.equal(t.given.length, 1);
  assert.equal(scheduled.length, 2, "no further retry scheduled after recovery");
});

test("bounded backoff stops after the configured delays and page visibility retries immediately", async () => {
  const t = ways();
  let visible: (() => void) | null = null;
  let allowSuccess = false;
  const scheduled: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const p = new PushSubscriber({
    ...t.w,
    key: async () => allowSuccess ? t.w.key() : null,
    onVisible: (fn) => { visible = fn; },
    schedule: (fn, ms) => {
      const item = { ms, fn, cancelled: false };
      scheduled.push(item);
      return () => { item.cancelled = true; };
    },
  });
  await p.subscribe();
  for (let i = 0; i < PUSH_RETRY_DELAYS_MS.length; i++) {
    assert.equal(scheduled.length, i + 1);
    assert.equal(scheduled[i]!.ms, PUSH_RETRY_DELAYS_MS[i]);
    scheduled[i]!.fn();
    await settled();
  }
  assert.equal(scheduled.length, PUSH_RETRY_DELAYS_MS.length, "automatic backoff is bounded");
  assert.equal(p.waiting, true);

  allowSuccess = true;
  visible!();
  await settled();
  assert.equal(p.waiting, false);
  assert.equal(t.given.length, 1);

  const before = t.keys();
  visible!();
  await settled();
  assert.equal(t.keys(), before, "visibility change with nothing waiting asks nothing");
});
