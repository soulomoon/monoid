import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { constants as zlibConstants, createZstdCompress, zstdCompressSync } from "node:zlib";
import { pionCrypto } from "../web/src/core/pion-crypto.ts";
import { PendingStorage } from "../web/src/core/pion-host.ts";
import { pionShell } from "../web/src/core/pion-shell.ts";
import { pionSqliteOwner } from "../web/src/core/pion-sqlite.ts";
import { startPionWeb } from "../web/src/core/pion-worker.ts";
import { pionZstd } from "../web/src/core/pion-zstd.ts";

const abc = [97, 98, 99];
const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const encode = (text: string) => new TextEncoder().encode(text);
const unused = (): never => { throw new Error("unexpected host operation") };

// Fixed slots for the directory, operation, arguments, length and one reply. Reacquire
// every view on access, as the worker does when Wasm grows during a suspended wait.
function host(get: Parameters<typeof pionShell>[2]["get"], suspending = true, wake?: () => void, loadIroh?: NonNullable<Parameters<typeof pionShell>[7]>["loadIroh"]) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const length = () => new DataView(memory.buffer, 512, 8);
  const pending = new PendingStorage();
  const allocations: bigint[] = [];
  let wakes = 0;
  const shell = pionShell({
    suspending, view, free: unused,
    alloc(size) { allocations.push(size); return 1024n },
    cstr(ptr) {
      const tail = new Uint8Array(memory.buffer, Number(ptr));
      return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
    },
    answer(bytes, out) {
      assert.equal(out, 512n);
      length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
      if (!bytes) return 0n;
      view(544n, BigInt(bytes.length)).set(bytes);
      return 544n;
    },
  }, "x", { get, set: unused, delete: unused }, unused,
  { totalCalls: 0, totalUs: 0, turn: unused, table: unused }, () => { wakes++; wake?.() }, suspending ? pending : undefined, {
    ...(loadIroh ? { loadIroh } : {}),
    crypto: pionCrypto,
    zstd: pionZstd,
  });
  const sh = shell.imports;
  view(8n, 32n).set(encode("x\0storage.get\0"));
  const start = () => assert.equal(sh.bsh_start(8n), 1);
  start();
  return {
    memory, view, start, pending, stop: sh.bsh_stop, wakes: () => wakes,
    random: sh.bsh_random, allocations, shutdown: shell.shutdown,
    cancel(id: bigint) {
      return this.ask("fetch.cancel", `{"id":${id}}`);
    },
    ask(op: string, args: string | object) {
      const input = encode(typeof args === "string" ? args : JSON.stringify(args));
      view(1024n, 64n).set(encode(op + "\0"));
      view(1088n, BigInt(input.length)).set(input);
      const ptr = sh.bsh_ask(1024n, 1088n, BigInt(input.length), 512n);
      assert.ok(typeof ptr === "bigint");
      return JSON.parse(new TextDecoder().decode(view(ptr, length().getBigInt64(0, true))));
    },
    send(id: bigint, op: string, args: object, body?: number[] | Uint8Array) {
      const input = encode(JSON.stringify(args));
      const size = BigInt(body?.length ?? 0);
      view(1024n, 64n).set(encode(op + "\0"));
      view(1088n, BigInt(input.length)).set(input);
      if (body) view(2048n, size).set(body);
      sh.bsh_call(id, 1024n, 1088n, BigInt(input.length), 2048n, size, Number(!!body));
      view(1024n, 1024n + size).fill(0);
    },
    take(ptr = sh.bsh_wait(0n, 512n)) {
      assert.ok(typeof ptr === "bigint" && ptr !== 0n);
      const size = length().getBigInt64(0, true);
      const frame = view(ptr, size);
      const header = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const id = header.getBigUint64(0, true);
      const flag = frame[8];
      const end = 13 + header.getUint32(9, true);
      const text = new TextDecoder().decode(frame.subarray(13, end));
      if (flag !== 1) assert.equal(frame.length, end);
      if (flag === 2) return { id, error: text };
      assert.ok(flag === 0 || flag === 1);
      return { id, json: JSON.parse(text), bytes: flag ? [...frame.subarray(end)] : undefined };
    },
    call(sha256?: unknown) {
      const args = encode(JSON.stringify({ key: "value", sha256 }));
      const len = BigInt(args.length);
      view(48n, len).set(args);
      sh.bsh_call(0x7123456789abcdefn, 10n, 48n, len, 0n, 0n, 0);
      view(48n, len).fill(0);
    },
    wait: (ms = 0n) => sh.bsh_wait(ms, 512n),
    check(ptr: bigint, flag: number, text: string, payload: number[] = []) {
      const data = encode(text);
      assert.deepEqual([...view(ptr, length().getBigInt64(0, true))], [
        0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x71, flag, data.length, 0, 0, 0, ...data, ...payload,
      ]);
    },
  };
}

for (const [size, chunks] of [[0, []], [65536, [65536]], [65537, [65536, 1]]] as const) {
  test(`bsh_random(${size}) fills only the allocated Wasm range in WebCrypto chunks`, t => {
    const h = host(unused);
    h.memory.grow(1);
    const region = h.view(1023n, BigInt(size + 2));
    region.fill(0x5a);
    const random = t.mock.method(crypto, "getRandomValues");
    assert.equal(h.random(size), size ? 1024n : 0n);
    assert.deepEqual(h.allocations, size ? [BigInt(size)] : []);
    const ranges = random.mock.calls.map(({ arguments: [part] }) => {
      assert.ok(part instanceof Uint8Array);
      assert.equal(part.buffer, h.memory.buffer);
      return [part.byteOffset, part.byteLength];
    });
    assert.deepEqual(ranges, chunks.map((length, i) => [1024 + i * 65536, length]));
    assert.equal(region[0], 0x5a);
    assert.equal(region[size + 1], 0x5a);
  });
}

for (const asyncRead of [false, true]) {
  const mode = asyncRead ? "async" : "sync";
  const read = (bytes?: Uint8Array) => (key: string) => {
    assert.equal(key, "value");
    return asyncRead ? Promise.resolve(bytes) : bytes;
  };

  test(mode + " storage.get verifies only the borrowed range and returns the same snapshot", async () => {
    let source: Uint8Array;
    const h = host(key => read(source.subarray(1, 4))(key));
    source = h.view(1000n, 5n);
    source.set([255, ...abc, 255]);
    h.call(hash);
    const reply = h.wait(1000n);
    assert.ok(reply instanceof Promise);
    if (asyncRead) await Promise.resolve(); // Let the read deliver its view to the shell.
    source.fill(0);
    h.memory.grow(1);
    assert.equal(h.wakes(), 0);
    h.check(await reply, 1, '{"verified":true}', abc);
    await Promise.resolve();
    assert.equal(h.wakes(), 1);
    assert.equal(h.wait(), 0n);
  });

  test(mode + " storage.get distinguishes an empty value, damage and absence", async () => {
    const h = host(read(new Uint8Array()));
    h.call(empty);
    h.check(await h.wait(1000n), 1, '{"verified":true}');
    h.call(hash);
    h.check(await h.wait(1000n), 0, '{"damaged":true}');
    const damaged = host(read(Uint8Array.from(abc)));
    damaged.call(empty);
    damaged.check(await damaged.wait(1000n), 0, '{"damaged":true}');
    const missing = host(read());
    missing.call(hash);
    missing.check(await missing.wait(1000n), 0, '{"none":true}');
  });

  test(mode + " storage.get ignores malformed hashes and preserves ordinary read timing", async t => {
    const digest = t.mock.method(crypto.subtle, "digest");
    const h = host(read(Uint8Array.from(abc)));
    for (const value of [undefined, "", null, true, 1, [hash], hash.toUpperCase(), hash.slice(1),
      hash + "0", hash + "\n", "g" + hash.slice(1)]) {
      h.call(value);
      const ptr = h.wait(1000n);
      assert.equal(ptr instanceof Promise, asyncRead);
      h.check(await ptr, 1, "{}", abc);
    }
    assert.equal(digest.mock.callCount(), 0);
  });

  test(mode + " storage.get preserves read errors even with a valid digest", async () => {
    const h = host(() => {
      const error = new Error("read π");
      if (asyncRead) return Promise.reject(error);
      throw error;
    });
    h.call(hash);
    h.check(await h.wait(1000n), 2, "read π");
    await h.pending.stop(run => run(), async () => h.stop());
  });
}

test("a synchronous host can take the verified reply on the next wake without JSPI", async () => {
  let wake!: () => void;
  const notified = new Promise<void>(resolve => { wake = resolve });
  const h = host(() => Uint8Array.from(abc), false, wake);
  h.call(hash);
  assert.equal(h.wait(), 0n);
  await notified;
  h.check(await h.wait(), 1, '{"verified":true}', abc);
  assert.equal(h.wakes(), 1);
});

test("unavailable WebCrypto leaves the bytes unverified", t => {
  t.mock.getter(globalThis, "crypto", () => undefined);
  const h = host(() => Uint8Array.from(abc));
  h.call(hash);
  const ptr = h.wait();
  assert.ok(typeof ptr === "bigint");
  h.check(ptr, 1, "{}", abc);
});

test("digest rejection returns the original snapshot unverified", async t => {
  t.mock.method(crypto.subtle, "digest", async () => { throw new Error("unsupported") });
  const bytes = Uint8Array.from(abc);
  const h = host(() => bytes);
  h.call(hash);
  bytes.fill(0);
  h.check(await h.wait(1000n), 1, "{}", abc);
});

test("stop drains a pending digest without waking or delivering to a restarted shell", async t => {
  let finish!: (result: ArrayBuffer) => void;
  const digest = new Promise<ArrayBuffer>(resolve => { finish = resolve });
  t.mock.method(crypto.subtle, "digest", () => digest);
  const h = host(async () => Uint8Array.from(abc));
  h.call(hash);
  const reply = h.wait(1000n);
  assert.ok(reply instanceof Promise);
  await Promise.resolve();
  let drained = false;
  const stop = h.pending.stop(run => run(), async () => h.stop()).then(() => { drained = true });
  h.start();
  assert.equal(await reply, 0n);
  await setImmediate();
  assert.equal(drained, false);
  finish(new ArrayBuffer(32));
  await stop;
  assert.equal(h.wakes(), 0);
  assert.equal(h.wait(), 0n);
});

const request = { method: "GET", url: "https://example.invalid/data" };
const big = 2n ** 60n + 1n;

test("fetch returns a binary frame even for an empty response", async t => {
  const sent = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  const h = host(unused);
  h.send(big, "fetch", request);
  assert.deepEqual(h.take(await h.wait(1000n)), {
    id: big, json: { status: 204, headers: [], redirected: false }, bytes: [],
  });
  assert.equal(sent.mock.callCount(), 1);
});

function network(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: {
    url: string;
    init: RequestInit;
    respond(response: Response): void;
    fail(error: Error): void;
  }[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) =>
    new Promise<Response>((respond, fail) => sent.push({ url, init, respond, fail })));
  return sent;
}

function source() {
  let input!: ReadableStreamDefaultController<Uint8Array>;
  let pulls = 0, cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { input = controller },
    pull() { pulls++ },
    cancel() { cancelled++ },
  }, { highWaterMark: 0 });
  return { input, body, pulls: () => pulls, cancelled: () => cancelled };
}

const head = { status: 200, headers: [], redirected: false };
const handle = { id: 1 };

test("HTTP validates before fetch and preserves unknown operations", t => {
  const sent = network(t);
  const h = host(unused);
  h.send(1n, "unknown.op", {});
  h.send(2n, "fetch", {});
  h.send(3n, "stream.open", { method: "GET" });
  assert.deepEqual(h.take(), { id: 1n, error: "no operation unknown.op" });
  assert.deepEqual(h.take(), { id: 2n, error: "missing method" });
  assert.deepEqual(h.take(), { id: 3n, error: "missing url" });
  assert.equal(sent.length, 0);
});

for (const suspending of [false, true]) {
  test(`HTTP snapshots Wasm inputs and routes out-of-order completions (JSPI=${suspending})`, async t => {
    const sent = network(t);
    const h = host(unused, suspending);
    h.send(big, "fetch", { ...request, method: "POST", redirect: "follow", headers: [["x-a", "1"], ["x-a", "2"]] }, abc);
    h.send(big + 1n, "fetch", { ...request, method: "PUT", redirect: "error" }, []);
    h.send(big + 2n, "fetch", request);
    h.memory.grow(1);
    assert.equal(sent.length, 3);
    assert.equal(sent[0]!.url, request.url);
    assert.equal(sent[0]!.init.method, "POST");
    assert.equal(new Headers(sent[0]!.init.headers).get("x-a"), "1, 2");
    assert.deepEqual(sent.map(s => s.init.body), [Uint8Array.from(abc), new Uint8Array(), undefined]);
    assert.deepEqual(sent.map(s => s.init.redirect), ["follow", "error", "manual"]);
    assert.equal(h.wait(), 0n);
    const pending = suspending ? h.wait(1000n) : undefined;
    if (suspending) assert.ok(pending instanceof Promise);
    const opaque = Response.error();
    Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
    sent[2]!.respond(opaque);
    assert.equal(h.wakes(), 0);
    await setImmediate();
    assert.deepEqual(h.take(await pending), { id: big + 2n, error: "HTTP response unavailable to the browser" });
    assert.equal(h.wakes(), 1);
    sent[1]!.fail(new Error("redirect denied"));
    const response = new Response(Uint8Array.of(0, 255), { status: 404, headers: { "x-reply": "yes" } });
    Object.defineProperty(response, "redirected", { value: true });
    sent[0]!.respond(response);
    await setImmediate();
    assert.deepEqual(h.take(), { id: big + 1n, error: "redirect denied" });
    assert.deepEqual(h.take(), {
      id: big, json: { status: 404, headers: [["x-reply", "yes"]], redirected: true }, bytes: [0, 255],
    });
    assert.deepEqual(h.cancel(big), { value: false });
    assert.equal(h.wait(), 0n);
    assert.equal(sent.length, 3);
  });
}

test("HTTP cancels exactly one Int64 request, even before the head or after a body starts", async t => {
  const sent = network(t);
  const h = host(unused);
  const late = source(), active = source();
  h.send(big, "stream.open", request);
  h.send(big + 1n, "fetch", request);
  assert.deepEqual(h.cancel(big), { value: true });
  assert.deepEqual(h.cancel(big), { value: false });
  assert.equal(sent[0]!.init.signal?.aborted, true);
  assert.equal(sent[1]!.init.signal?.aborted, false);
  sent[0]!.respond(new Response(late.body));
  sent[1]!.respond(new Response(active.body));
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "cancelled" });
  assert.equal(late.cancelled(), 1);
  assert.equal(active.pulls(), 1);
  assert.deepEqual(h.cancel(big + 1n), { value: true });
  assert.equal(active.cancelled(), 1);
  assert.equal(active.body.locked, false);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 1n, error: "cancelled" });
  h.send(1n, "stream.read", handle);
  assert.deepEqual(h.take(), { id: 1n, error: "no handle 1" });
  assert.equal(h.wait(), 0n);
});

test("HTTP head deadline ends on headers and fetch restarts the stall deadline per chunk", async t => {
  const sent = network(t);
  const h = host(unused);
  const a = source(), b = source();
  h.send(1n, "stream.open", { ...request, timeoutMs: 10 });
  h.send(2n, "fetch", { ...request, timeoutMs: 5, stallMs: 12 });
  h.send(3n, "fetch", { ...request, timeoutMs: 5 });
  sent[1]!.respond(new Response(a.body));
  sent[2]!.respond(new Response(b.body));
  await setImmediate();
  t.mock.timers.tick(9);
  assert.equal(h.wait(), 0n);
  a.input.enqueue(Uint8Array.of(7));
  await setImmediate();
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 1n, error: "no answer within 10 ms" });
  assert.equal(sent[0]!.init.signal?.aborted, true);
  assert.deepEqual(h.cancel(1n), { value: false });
  t.mock.timers.tick(10);
  assert.equal(h.wait(), 0n);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 2n, error: "nothing more came within 12 ms" });
  assert.equal(a.cancelled(), 1);
  assert.equal(sent[1]!.init.signal?.aborted, true);
  t.mock.timers.tick(1000000);
  b.input.enqueue(Uint8Array.of(4));
  b.input.enqueue(Uint8Array.of(5, 6));
  b.input.close();
  await setImmediate();
  assert.deepEqual(h.take(), { id: 3n, json: head, bytes: [4, 5, 6] });
  assert.equal(b.body.locked, false);
  assert.equal(h.wait(), 0n);
});

test("HTTP streams pull on demand, distinguish empty chunks and EOF, and close idempotently", async t => {
  const sent = network(t);
  const h = host(unused);
  const s = source();
  h.send(big, "stream.open", { ...request, method: "POST", timeoutMs: 3 }, []);
  sent[0]!.respond(new Response(s.body));
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: { ...head, ...handle }, bytes: undefined });
  assert.deepEqual(sent[0]!.init.body, new Uint8Array());
  assert.deepEqual(h.cancel(big), { value: false });
  t.mock.timers.tick(100);
  assert.equal(s.pulls(), 0);
  h.send(2n, "stream.read", handle);
  h.send(3n, "stream.read", handle);
  await setImmediate();
  assert.equal(s.pulls(), 1);
  s.input.enqueue(new Uint8Array());
  await setImmediate();
  assert.deepEqual(h.take(), { id: 2n, json: {}, bytes: [] });
  assert.equal(s.pulls(), 2);
  s.input.enqueue(Uint8Array.of(1, 2));
  await setImmediate();
  assert.deepEqual(h.take(), { id: 3n, json: {}, bytes: [1, 2] });
  assert.equal(s.pulls(), 2);
  s.input.close();
  h.send(4n, "stream.read", handle);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 4n, json: { end: true }, bytes: undefined });
  assert.equal(s.body.locked, false);
  for (const id of [5n, 6n]) {
    h.send(id, "stream.close", handle);
    assert.deepEqual(h.take(), { id, json: {}, bytes: undefined });
  }
  h.send(7n, "stream.read", handle);
  assert.deepEqual(h.take(), { id: 7n, error: "no handle 1" });
});

test("HTTP timed out and cancelled reads leave the same pull available to the next reader", async t => {
  const sent = network(t);
  const h = host(unused);
  const s = source();
  h.send(1n, "stream.open", request);
  sent[0]!.respond(new Response(s.body));
  await setImmediate();
  h.take();
  h.send(big, "stream.read", { ...handle, timeoutMs: 2, stallMs: 5 });
  h.send(big + 1n, "stream.read", { ...handle, timeoutMs: 3 });
  h.send(big + 2n, "stream.read", handle);
  assert.deepEqual(h.cancel(big + 2n), { value: true });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 2n, error: "cancelled" });
  t.mock.timers.tick(4);
  await setImmediate();
  assert.equal(h.wait(), 0n);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "nothing more came within 5 ms" });
  assert.deepEqual(h.cancel(big), { value: false });
  t.mock.timers.tick(3);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 1n, error: "nothing more came within 3 ms" });
  s.input.enqueue(Uint8Array.of(7));
  await setImmediate();
  assert.equal(s.pulls(), 1);
  h.send(2n, "stream.read", handle);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 2n, json: {}, bytes: [7] });
  h.send(3n, "stream.read", handle);
  h.send(4n, "stream.read", handle);
  assert.deepEqual(h.cancel(3n), { value: true });
  s.input.enqueue(Uint8Array.of(8));
  await setImmediate();
  assert.deepEqual(h.take(), { id: 3n, error: "cancelled" });
  assert.deepEqual(h.take(), { id: 4n, json: {}, bytes: [8] });
  assert.equal(s.cancelled(), 0);
  assert.equal(s.pulls(), 2);
  h.send(5n, "stream.close", handle);
  assert.equal(s.cancelled(), 1);
  assert.equal(sent[0]!.init.signal?.aborted, true);
});

test("HTTP stream errors fail queued reads and closing a pending read retires its timer", async t => {
  const sent = network(t);
  const h = host(unused);
  const a = source(), b = source();
  h.send(1n, "stream.open", request);
  h.send(2n, "stream.open", request);
  sent[0]!.respond(new Response(a.body));
  sent[1]!.respond(new Response(b.body));
  await setImmediate();
  h.take();
  h.take();
  h.send(3n, "stream.read", handle);
  h.send(4n, "stream.read", handle);
  a.input.error(new Error("broken"));
  await setImmediate();
  for (const id of [3n, 4n]) assert.deepEqual(h.take(), { id, error: "broken" });
  assert.equal(a.body.locked, false);
  h.send(5n, "stream.read", { id: 2, stallMs: 9 });
  h.send(6n, "stream.close", { id: 2 });
  assert.equal(b.cancelled(), 1);
  assert.deepEqual(h.take(), { id: 6n, json: {}, bytes: undefined });
  await setImmediate();
  assert.deepEqual(h.take(), { id: 5n, error: "cancelled" });
  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(h.wait(), 0n);
});

test("HTTP stop and trap cleanup abort synchronously, drain only storage and ignore stale generations", async t => {
  const sent = network(t);
  let commit!: (bytes: Uint8Array) => void;
  const disk = new Promise<Uint8Array>(resolve => { commit = resolve });
  const h = host(() => disk);
  const issued = t.mock.method(h.pending, "issued");
  const a = source(), late = source();
  h.send(1n, "stream.open", request);
  sent[0]!.respond(new Response(a.body));
  await setImmediate();
  h.take();
  h.send(2n, "stream.read", { ...handle, stallMs: 5 });
  h.send(big, "stream.open", { ...request, timeoutMs: 6 });
  h.call();
  assert.equal(issued.mock.callCount(), 1);
  let stopped = false;
  const drain = h.pending.stop(run => run(), async () => h.shutdown()).then(() => { stopped = true });
  assert.equal(a.cancelled(), 1);
  assert.equal(a.body.locked, false);
  assert.ok(sent.every(s => s.init.signal?.aborted));
  await setImmediate();
  assert.equal(stopped, false);
  commit(Uint8Array.of(5));
  await setImmediate();
  assert.equal(stopped, true);
  await drain;
  const wakes = h.wakes();
  h.start();
  h.send(big, "fetch", request);
  sent[1]!.respond(new Response(late.body));
  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(late.cancelled(), 1);
  assert.equal(h.wakes(), wakes);
  assert.equal(h.wait(), 0n);
  assert.deepEqual(h.cancel(big), { value: true });
  h.send(4n, "stream.open", request);
  const b = source();
  sent[3]!.respond(new Response(b.body));
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "cancelled" });
  assert.deepEqual(h.take(), { id: 4n, json: { ...head, id: 2 }, bytes: undefined });
  h.stop();
  assert.equal(b.cancelled(), 1);
  assert.equal(sent[3]!.init.signal?.aborted, true);
});

test("HTTP stream heads preserve visible metadata; a bodyless response ends on the first read", async t => {
  const sent = network(t);
  const h = host(unused, false);
  h.send(1n, "stream.open", { ...request, method: "HEAD", redirect: "follow" });
  const response = new Response(null, { status: 204, headers: { "x-custom": "head" } });
  Object.defineProperty(response, "redirected", { value: true });
  sent[0]!.respond(response);
  await setImmediate();
  assert.deepEqual(h.take(), {
    id: 1n, json: { id: 1, status: 204, headers: [["x-custom", "head"]], redirected: true }, bytes: undefined,
  });
  h.send(2n, "stream.read", handle);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 2n, json: { end: true }, bytes: undefined });
  h.stop();
});

test("HTTP stopping before delivery releases the handle and isolates late failure with a reused id", async t => {
  const sent = network(t);
  const h = host(unused, false);
  const s = source();
  h.send(1n, "stream.open", request);
  h.send(big, "fetch", request);
  sent[0]!.respond(new Response(s.body));
  await Promise.resolve(); // Head accepted, reply not yet delivered.
  assert.equal(s.body.locked, true);
  h.stop();
  assert.equal(s.cancelled(), 1);
  assert.equal(s.body.locked, false);
  h.start();
  h.send(big, "fetch", request);
  sent[1]!.fail(new Error("old"));
  await setImmediate();
  assert.equal(h.wakes(), 0);
  assert.equal(h.wait(), 0n);
  assert.deepEqual(h.cancel(big), { value: true });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "cancelled" });
  assert.equal(h.wait(), 0n);
});

const wsUrl = "wss://example.invalid/socket";

test("WebSocket constructor refusal is a redacted ws.open error", async t => {
  t.mock.method(globalThis, "WebSocket", class {
    constructor() { throw new Error(wsUrl + " private-protocol") }
  });
  const h = host(unused);
  h.send(big, "ws.open", { url: wsUrl, protocols: ["private-protocol"] });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "websocket refused" });
});

const events = { url: "wss://example.invalid/prefix/v1/events", protocols: ["stillfail-events", "stillfail-token.fake"] };
const hub = { url: wsUrl, headers: [], protocols: [], binary: true, duplex: false, control: false, timeoutMs: 10_000 };
const wsLimit = 16 * 1024 * 1024;

function sockets(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const peers: Peer[] = [];
  class Peer {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    binaryType = "blob";
    bufferedAmount = 0;
    sent: (string | Uint8Array)[] = [];
    closes = 0;
    url: string;
    protocols: string[];
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    constructor(url: string, protocols: string[]) {
      this.url = url;
      this.protocols = protocols;
      peers.push(this);
    }
    open() { this.readyState = 1; this.onopen?.() }
    send(data: string | Uint8Array) { this.sent.push(data) }
    close() { this.readyState = 2; this.closes++ }
    receive(data: string | ArrayBuffer) { this.onmessage?.({ data }) }
    remote(code: number, reason: string) { this.readyState = 3; this.onclose?.({ code, reason }) }
    detached() {
      assert.deepEqual([this.onopen, this.onmessage, this.onerror, this.onclose], [null, null, null, null]);
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  Object.defineProperty(globalThis, "WebSocket", { ...original, value: Peer });
  t.after(() => { Object.defineProperty(globalThis, "WebSocket", original) });
  return peers;
}

for (const suspending of [false, true]) {
  test(`WebSocket preserves early frames, writes and remote close across grow (JSPI=${suspending})`, async t => {
    const peers = sockets(t);
    const h = host(unused, suspending);
    const issued = t.mock.method(h.pending, "issued");
    h.send(big, "ws.open", hub);
    const peer = peers[0]!;
    assert.equal(peer.url, wsUrl);
    assert.equal(peer.binaryType, "arraybuffer");
    const pending = suspending ? h.wait(1000n) : undefined;
    if (suspending) assert.ok(pending instanceof Promise);
    peer.open();
    peer.receive("");
    peer.receive(new ArrayBuffer(0));
    peer.receive("π");
    const bytes = Uint8Array.from({ length: 32768 + 8 }, (_, i) => i % 251);
    peer.receive(bytes.buffer);
    h.memory.grow(1);
    assert.equal(h.wakes(), 0);
    await setImmediate();
    assert.deepEqual(h.take(await pending), { id: big, json: handle, bytes: undefined });
    assert.equal(h.wakes(), 1);
    assert.deepEqual(h.cancel(big), { value: false });
    h.send(1n, "ws.send", { ...handle, text: "" });
    h.send(2n, "ws.send", { ...handle, text: "ignored" }, []);
    h.send(3n, "ws.send", handle, bytes);
    h.memory.grow(1);
    for (const id of [1n, 2n, 3n]) assert.deepEqual(h.take(), { id, json: {}, bytes: undefined });
    assert.deepEqual(peer.sent, ["", new Uint8Array(), bytes]);
    peer.remote(4002, "结束");
    peer.detached();
    h.send(4n, "ws.send", { ...handle, text: "late" });
    assert.deepEqual(h.take(), { id: 4n, error: "websocket not open" });
    for (let i = 5n; i <= 10n; i++) h.send(i, "ws.next", handle);
    await setImmediate();
    assert.deepEqual(h.take(), { id: 5n, json: { text: "" }, bytes: undefined });
    assert.deepEqual(h.take(), { id: 6n, json: { binary: true }, bytes: [] });
    assert.deepEqual(h.take(), { id: 7n, json: { text: "π" }, bytes: undefined });
    assert.deepEqual(h.take(), { id: 8n, json: { binary: true }, bytes: [...bytes] });
    assert.deepEqual(h.take(), { id: 9n, json: { end: true, code: 4002, reason: "结束" }, bytes: undefined });
    assert.deepEqual(h.take(), { id: 10n, json: { end: true }, bytes: undefined });
    assert.equal(issued.mock.callCount(), 0);
    h.stop();
  });
}

test("WebSocket rejects unsupported handshakes and control frames without connecting", async t => {
  const peers = sockets(t);
  const h = host(unused);
  const options = [{ headers: [["x-a", "private"]] }, { control: true }, { caPem: "ca" },
    { entry: {} }, { dscp: 1 }, { race: true }, { hedgeMs: 1 }];
  for (const [i, option] of options.entries()) {
    const id = BigInt(i + 1);
    h.send(id, "ws.open", { ...events, ...option });
    await setImmediate();
    assert.deepEqual(h.take(), { id, error: "unsupported browser websocket options" });
    assert.deepEqual(h.cancel(id), { value: false });
  }
  h.send(8n, "ws.ping", handle);
  assert.deepEqual(h.take(), { id: 8n, error: "no operation ws.ping" });
  assert.equal(peers.length, 0);
});

test("WebSocket opening refusal, cancellation and deadlines dispose only the matching call", async t => {
  const peers = sockets(t);
  const h = host(unused);
  for (let i = 0n; i < 5n; i++) h.send(big + i, "ws.open", i === 3n ? hub : events);
  const stale = peers[0]!.onopen!;
  assert.deepEqual(h.cancel(big), { value: true });
  assert.deepEqual(h.cancel(big), { value: false });
  peers[1]!.remote(1006, wsUrl);
  peers[2]!.onerror!();
  stale();
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "cancelled" });
  assert.deepEqual(h.take(), { id: big + 1n, error: "websocket refused (1006)" });
  assert.deepEqual(h.take(), { id: big + 2n, error: "websocket refused" });
  t.mock.timers.tick(9999);
  await setImmediate();
  assert.equal(h.wait(), 0n);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 3n, error: "websocket: open timed out within 10000 ms" });
  assert.equal(peers[4]!.closes, 0);
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 4n, error: "websocket: open timed out within 20000 ms" });
  for (const peer of peers) peer.detached();
  assert.deepEqual(peers.map(p => p.closes), [1, 0, 1, 1, 1]);
  h.send(big, "ws.open", hub);
  peers[5]!.open();
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: handle, bytes: undefined });
  h.stop();
});

test("WebSocket only pings text cloud events, keeps protocol order and ignores binary unless requested", async t => {
  const peers = sockets(t);
  const h = host(unused);
  h.send(1n, "ws.open", events);
  h.send(2n, "ws.open", hub);
  h.send(3n, "ws.open", { url: events.url, protocols: [] });
  h.send(4n, "ws.open", { ...events, binary: true });
  for (const p of peers) p.open();
  const cloud = peers[0]!;
  assert.deepEqual(cloud.protocols, events.protocols);
  await setImmediate();
  for (let i = 1; i <= 4; i++) assert.deepEqual(h.take(), { id: BigInt(i), json: { id: i }, bytes: undefined });
  cloud.receive(new ArrayBuffer(1));
  cloud.receive("pong");
  h.send(5n, "ws.next", handle);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 5n, json: { text: "pong" }, bytes: undefined });
  t.mock.timers.tick(24999);
  assert.equal(cloud.sent.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(cloud.sent, ["ping"]);
  t.mock.timers.tick(25000);
  assert.deepEqual(cloud.sent, ["ping", "ping"]);
  assert.ok(peers.slice(1).every(p => !p.sent.length));
  cloud.remote(1000, "");
  t.mock.timers.tick(25000);
  assert.equal(cloud.sent.length, 2);
  h.stop();
});

test("WebSocket next cancellation preserves FIFO, local close releases all readers and drops queued data", async t => {
  const peers = sockets(t);
  const h = host(unused);
  h.send(1n, "ws.open", hub);
  h.send(2n, "ws.open", events);
  peers[0]!.open();
  peers[1]!.open();
  await setImmediate();
  h.take();
  h.take();
  for (let i = 0n; i < 5n; i++) h.send(big + i, "ws.next", handle);
  assert.deepEqual(h.cancel(big + 1n), { value: true });
  peers[0]!.receive("a");
  peers[0]!.receive("b");
  peers[1]!.receive("discard");
  assert.deepEqual(h.cancel(big), { value: false });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 1n, error: "cancelled" });
  assert.deepEqual(h.take(), { id: big, json: { text: "a" }, bytes: undefined });
  assert.deepEqual(h.take(), { id: big + 2n, json: { text: "b" }, bytes: undefined });
  for (const id of [7n, 8n]) {
    h.send(id, "ws.close", handle);
    assert.deepEqual(h.take(), { id, json: {}, bytes: undefined });
  }
  await setImmediate();
  for (const id of [big + 3n, big + 4n]) assert.deepEqual(h.take(), { id, json: { end: true }, bytes: undefined });
  assert.equal(peers[0]!.closes, 1);
  assert.equal(peers[1]!.closes, 0);
  h.send(9n, "ws.close", { id: 2 });
  h.take();
  h.send(10n, "ws.next", { id: 2 });
  assert.deepEqual(h.take(), { id: 10n, error: "no handle 2" });
  assert.equal(h.wait(), 0n);
});

for (const [options, limit] of [[events, 256], [hub, 1024]] as const) {
  test(`WebSocket overflow drains ${limit} accepted frames then reports the failure`, async t => {
    const peers = sockets(t);
    const h = host(unused);
    h.send(big, "ws.open", options);
    const peer = peers[0]!;
    peer.open();
    const stale = peer.onmessage!;
    const binary = options === hub;
    for (let i = 0; i < limit; i++) peer.receive(binary ? new ArrayBuffer(0) : "");
    assert.equal(peer.closes, 0);
    peer.receive("overflow");
    assert.equal(peer.closes, 1);
    peer.detached();
    stale({ data: "late" });
    await setImmediate();
    h.take();
    for (let i = 1; i <= limit + 1; i++) h.send(BigInt(i), "ws.next", handle);
    await setImmediate();
    for (let i = 1; i <= limit; i++) {
      assert.deepEqual(h.take(), binary ? { id: BigInt(i), json: { binary: true }, bytes: [] }
        : { id: BigInt(i), json: { text: "" }, bytes: undefined });
    }
    assert.deepEqual(h.take(), { id: BigInt(limit + 1), error: "websocket incoming queue overflow" });
    assert.equal(h.wait(), 0n);
    h.stop();
  });
}

test("WebSocket counts UTF-8 and binary bytes and enforces the incoming bound with an active reader", async t => {
  const peers = sockets(t);
  const h = host(unused);
  h.send(1n, "ws.open", hub);
  h.send(2n, "ws.open", hub);
  for (const peer of peers) peer.open();
  await setImmediate();
  h.take();
  h.take();
  const a = peers[0]!, b = peers[1]!;
  a.receive("π");
  h.send(3n, "ws.next", handle);
  await setImmediate();
  assert.deepEqual(h.take(), { id: 3n, json: { text: "π" }, bytes: undefined });
  a.receive(new ArrayBuffer(wsLimit - 2));
  a.receive("π");
  assert.equal(a.closes, 0);
  a.receive("a");
  assert.equal(a.closes, 1);
  h.send(4n, "ws.next", { id: 2 });
  b.receive(new ArrayBuffer(wsLimit + 1));
  await setImmediate();
  assert.deepEqual(h.take(), { id: 4n, error: "websocket incoming queue overflow" });
  assert.equal(b.closes, 1);
  h.stop();
});

test("WebSocket bounds browser writes, redacts send exceptions and releases blocked readers", async t => {
  const peers = sockets(t);
  const h = host(unused);
  h.send(1n, "ws.open", hub);
  const peer = peers[0]!;
  peer.open();
  await setImmediate();
  h.take();
  peer.bufferedAmount = wsLimit - 2;
  h.send(2n, "ws.send", { ...handle, text: "π" });
  assert.deepEqual(h.take(), { id: 2n, json: {}, bytes: undefined });
  h.send(3n, "ws.send", { ...handle, text: "πa" });
  h.send(4n, "ws.send", handle, [1, 2, 3]);
  for (const id of [3n, 4n]) {
    assert.deepEqual(h.take(), { id, error: "websocket: outgoing buffer limit exceeded (16777216 bytes)" });
  }
  assert.deepEqual(peer.sent, ["π"]);
  peer.bufferedAmount = 0;
  peer.send = () => { throw new Error(events.url) };
  h.send(5n, "ws.next", handle);
  h.send(6n, "ws.send", handle, [4]);
  assert.deepEqual(h.take(), { id: 6n, error: "websocket send failed" });
  await setImmediate();
  assert.deepEqual(h.take(), { id: 5n, error: "websocket send failed" });
  peer.detached();
  assert.equal(peer.closes, 1);
});

test("WebSocket and HTTP share call IDs and handles without cancelling or closing each other", async t => {
  const peers = sockets(t);
  const h = host(unused);
  const body = source();
  const fetches = t.mock.method(globalThis, "fetch", async () => new Response(body.body));
  h.send(big, "ws.open", events);
  h.send(big, "fetch", request);
  assert.deepEqual(h.take(), { id: big, error: "duplicate call" });
  assert.equal(fetches.mock.callCount(), 0);
  h.send(big + 1n, "stream.open", request);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 1n, json: { ...head, ...handle }, bytes: undefined });
  peers[0]!.open();
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: { id: 2 }, bytes: undefined });
  h.send(1n, "stream.close", { id: 2 });
  h.send(2n, "ws.close", handle);
  h.take();
  h.take();
  h.send(big, "stream.read", handle);
  h.send(big + 1n, "ws.next", { id: 2 });
  assert.deepEqual(h.cancel(big + 1n), { value: true });
  body.input.enqueue(Uint8Array.of(42));
  await setImmediate();
  assert.deepEqual(h.take(), { id: big + 1n, error: "cancelled" });
  assert.deepEqual(h.take(), { id: big, json: {}, bytes: [42] });
  assert.equal(peers[0]!.closes, 0);
  h.stop();
  assert.equal(peers[0]!.closes, 1);
  assert.equal(body.cancelled(), 1);
});

test("WebSocket shutdown retires connecting and live sockets before late callbacks or same-id restart", async t => {
  const peers = sockets(t);
  const h = host(unused);
  const issued = t.mock.method(h.pending, "issued");
  h.send(1n, "ws.open", events);
  h.send(big, "ws.open", hub);
  const live = peers[0]!, opening = peers[1]!;
  const lateOpen = opening.onopen!, lateError = opening.onerror!, lateMessage = live.onmessage!, lateClose = live.onclose!;
  live.open();
  h.send(2n, "ws.next", handle);
  h.shutdown();
  for (const p of peers) {
    p.detached();
    assert.equal(p.closes, 1);
  }
  assert.equal(issued.mock.callCount(), 0);
  h.start();
  h.send(big, "ws.open", events);
  lateOpen();
  lateError();
  lateMessage({ data: "old generation" });
  lateClose({ code: 1000, reason: "old generation" });
  await setImmediate();
  assert.equal(h.wait(), 0n);
  assert.equal(h.wakes(), 0);
  peers[2]!.open();
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: { id: 2 }, bytes: undefined });
  h.send(3n, "ws.next", { id: 2 });
  peers[2]!.onerror!();
  await setImmediate();
  assert.deepEqual(h.take(), { id: 3n, error: "websocket error" });
  peers[2]!.detached();
  t.mock.timers.tick(50000);
  assert.ok(peers.every(p => !p.sent.length));
  assert.equal(h.wait(), 0n);
  h.stop();
});

test("iroh.bind without a loader reports the missing browser binding", async () => {
  const h = host(unused);
  h.send(big, "iroh.bind", { relayUrls: [], relayOnly: true, lookup: false }, new Uint8Array(32));
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "iroh unavailable" });
  h.stop();
});

const relay = "https://relay.example.invalid/";
const entrance = "https://entry.example.invalid/";
const route = { entry: entrance, relay };
const addr = { id: "12".repeat(32), meshScope: "scope", relays: [relay] };
const key = Uint8Array.from({ length: 32 }, (_, i) => i);
const bind = { relayUrls: [relay], relayEntries: [route], relayAllowlist: [], relayToken: "example-token",
  backupKeepAliveMs: 4000, backupIdleMs: 16000 };
const dial = { id: 1, addr };
const conn = { id: 2 };
const sid = { id: 3 };
const remote = { kind: "application", reason: "done" };
const stats = { rxBytes: 42, txBytes: 100 };
const path = { id: "path", selected: true, relay, rttMs: 13, txPackets: 5, lostPackets: 1 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail });
  return { promise, resolve, reject };
}

class FakeStream {
  reads: (Uint8Array | null)[] = [];
  writes: Uint8Array[] = [];
  resets: number[] = [];
  finishes = 0;
  frees = 0;
  async read(): Promise<Uint8Array | null> { return this.reads.shift() ?? null }
  async write(bytes: Uint8Array) { this.writes.push(bytes) }
  async finish() { this.finishes++ }
  async stopped(): Promise<number | null> { return null }
  async reset(code: number) { this.resets.push(code) }
  free() { this.frees++ }
}

class FakeConnection {
  gone = deferred<typeof remote>();
  closes: [number, string][] = [];
  watches = 0;
  frees = 0;
  stream = new FakeStream();
  remoteId() { return addr.id }
  paths() { return [path] }
  stats() { return stats }
  closeReason(): typeof remote | null { return null }
  closedInfo() { this.watches++; return this.gone.promise }
  async openBi() { return this.stream }
  async openUni() { return this.stream }
  async acceptBi(): Promise<FakeStream | null> { return this.stream }
  close(code: number, reason: string) { this.closes.push([code, reason]); this.gone.resolve({ kind: "local", reason: "" }) }
  free() { this.frees++ }
}

function meshHost(suspending = true) {
  const calls: unknown[][] = [];
  const record = (op: string) => async (...args: unknown[]) => { calls.push([op, ...args]) };
  const peer = new FakeConnection();
  const endpoint = {
    id: () => "ab".repeat(32),
    addAddr(value: unknown) { calls.push(["addAddr", value]) },
    relayStatus: () => [{ url: relay, connected: true, access: entrance }],
    setRelayEntries: record("entries"), setDisabledRelays: record("disabled"),
    insertRelay: record("insert"), removeRelay: record("remove"), networkChange: record("wake"),
    async meshConfigure(config: object) { calls.push(["configure", config]); return { binding: { generation: 7 }, address: addr } },
    meshUseLeaf: record("use"), meshDetachLeaf: record("detach"), meshRemove: record("clear"),
    async connect(value: unknown, alpn: Uint8Array, extra: Uint8Array[], givenUp: Promise<void>) {
      calls.push(["connect", value, alpn, extra, givenUp]);
      return peer;
    },
    close: record("close"), free() { calls.push(["free"]) },
  };
  const module = { async bind(options: object) { calls.push(["bind", options]); return endpoint } };
  const h = host(unused, suspending, undefined, async () => { calls.push(["load"]); return module });
  const invoke = async (op: string, args: object, json: unknown = {}, payload?: Uint8Array, bytes?: number[]) => {
    h.send(big, op, args, payload);
    await setImmediate();
    assert.deepEqual(h.take(), { id: big, json, bytes });
  };
  const start = async () => {
    await invoke("iroh.bind", { ...bind, lookup: true, relayOnly: false, dht: true, allowPublicRelays: false }, handle, key);
  };
  const link = async () => {
    await start();
    await invoke("iroh.connect", dial, conn, encode("protocol"));
  };
  return { h, calls, peer, endpoint, module, invoke, start, link };
}

for (const suspending of [false, true]) {
  test(`iroh lazy relay-only bind and precise handshake snapshots (JSPI=${suspending})`, async t => {
    const { h, calls, peer, endpoint, invoke, link } = meshHost(suspending);
    const issued = t.mock.method(h.pending, "issued");
    assert.equal(calls.length, 0);
    assert.deepEqual(h.ask("istream.datagrams", {}), { value: false });
    assert.deepEqual(h.ask("tap.opus", {}), { value: false });
    const opening = link();
    h.memory.grow(1);
    await opening;
    assert.deepEqual(calls.slice(0, 2), [["load"], ["bind", { ...bind, secretKey: key }]]);
    assert.deepEqual(calls[2]!.slice(0, 4), ["connect", addr, encode("protocol"), []]);
    assert.ok(calls[2]![4] instanceof Promise);
    assert.deepEqual(h.ask("iroh.endpointId", handle), { value: endpoint.id() });
    assert.deepEqual(h.ask("iroh.relayStatus", handle), { value: endpoint.relayStatus() });
    assert.deepEqual(h.ask("iroh.addAddr", { ...handle, addr: { ...addr, ips: ["192.0.2.1:42"] } }), { value: null });
    assert.deepEqual(calls.at(-1), ["addAddr", addr]);
    assert.deepEqual(h.ask("conn.remoteId", conn), { value: addr.id });
    assert.deepEqual(h.ask("conn.paths", conn), { value: [{ ...path, ip: null }] });
    assert.deepEqual(h.ask("conn.stats", conn), { value: stats });
    assert.deepEqual(h.ask("conn.closeReason", conn), { value: null });
    await invoke("conn.openBi", conn, sid);
    const bytes = new Uint8Array([99, 3, 4, 100]).subarray(1, 3);
    peer.stream.reads.push(bytes);
    h.send(big, "istream.read", sid);
    const answer = suspending ? h.wait(1000n) : undefined;
    h.memory.grow(1);
    await setImmediate();
    assert.deepEqual(h.take(await answer), { id: big, json: {}, bytes: [3, 4] });
    assert.equal(issued.mock.callCount(), 0);
    assert.ok(h.wakes() > 0);
    h.stop();
    await setImmediate();
    assert.deepEqual(peer.stream.resets, [0]);
    assert.deepEqual(peer.closes, [[0, ""]]);
    assert.deepEqual(calls.slice(-2), [["close"], ["free"]]);
  });
}

test("iroh relay changes and leaf commands preserve the wire fields", async () => {
  const { h, calls, invoke, start } = meshHost();
  await start();
  const config = { scope: "leaf", transit: false, relayUrls: [relay], peers: [], globalRelays: [] };
  const use = { scope: "leaf", attachment: { id: [3, 2], signature: [1] } };
  const detach = { scope: "leaf", attachmentId: [3, 2] };
  await invoke("iroh.setRelayEntries", { ...handle, entries: [route] });
  await invoke("iroh.disabledRelays", { ...handle, peer: addr.id, relays: [relay], public: false });
  await invoke("iroh.insertRelay", { ...handle, url: relay, token: "example-token" });
  await invoke("iroh.insertRelay", { ...handle, url: relay });
  await invoke("iroh.removeRelay", { ...handle, url: relay });
  await invoke("iroh.networkChange", { ...handle, reconnectRelays: true });
  await invoke("iroh.networkChange", handle);
  await invoke("iroh.meshConfigure", { ...handle, ...config }, { binding: { generation: 7 }, address: addr });
  await invoke("iroh.meshUseLeaf", { ...handle, ...use });
  await invoke("iroh.meshDetachLeaf", { ...handle, ...detach });
  await invoke("iroh.meshRemove", { ...handle, scope: "leaf" });
  assert.deepEqual(calls.slice(2), [["entries", [route]], ["disabled", addr.id, [relay]],
    ["insert", relay, "example-token"], ["insert", relay], ["remove", relay], ["wake", true], ["wake"],
    ["configure", config], ["use", use], ["detach", detach], ["clear", "leaf"]]);
  h.stop();
});

test("iroh explicitly rejects native-only options and redacts binding exceptions", async () => {
  const { h, calls, start, endpoint } = meshHost();
  const reject = async (op: string, args: object, error: string) => {
    h.send(big, op, args, key);
    await setImmediate();
    assert.deepEqual(h.take(), { id: big, error });
  };
  for (const option of [{ alpns: ["01"] }, { allowPublicRelays: true }, { discovery: true }, { dscp: 12 }]) {
    await reject("iroh.bind", { ...bind, ...option }, "unsupported browser endpoint options");
  }
  await reject("iroh.accept", handle, "browser endpoints cannot accept connections");
  assert.equal(calls.length, 0);
  await start();
  await reject("iroh.disabledRelays", { ...handle, peer: addr.id, public: true }, "unsupported public relay filter");
  await reject("iroh.connect", { ...handle, addr: { ...addr, disabledRelays: [relay] } }, "unsupported dial relay filter");
  await reject("iroh.connect", { ...dial, additional: ["xx"] }, "invalid ALPN");
  assert.equal(calls.length, 2);
  endpoint.connect = async () => { throw new Error(relay + bind.relayToken) };
  endpoint.relayStatus = () => { throw new Error(relay) };
  await reject("iroh.connect", dial, "iroh operation failed");
  assert.deepEqual(h.ask("iroh.relayStatus", handle), { error: "iroh query failed" });
  h.stop();
});

test("iroh adjacent bigint dials get independent givenUp signals and a late connection is closed", async () => {
  const { h, start, endpoint, peer } = meshHost();
  await start();
  const first = deferred<FakeConnection>(), second = deferred<FakeConnection>();
  const given: number[] = [];
  const offered: Uint8Array[][] = [];
  endpoint.connect = async (_addr, alpn, additional, givenUp) => {
    const n = offered.length;
    offered.push([alpn, ...additional]);
    void givenUp.then(() => given.push(n));
    return (n ? second : first).promise;
  };
  h.send(big, "iroh.connect", { ...dial, additional: ["0Afe", "00"] }, abc);
  h.send(big + 1n, "iroh.connect", dial, []);
  h.memory.grow(1);
  assert.deepEqual(h.cancel(big), { value: true });
  assert.deepEqual(h.cancel(big), { value: false });
  second.resolve(peer);
  await setImmediate();
  assert.deepEqual(offered, [[Uint8Array.from(abc), Uint8Array.of(10, 254), Uint8Array.of(0)], [new Uint8Array()]]);
  assert.deepEqual(given, [0]);
  assert.deepEqual(h.take(), { id: big, error: "cancelled" });
  assert.deepEqual(h.take(), { id: big + 1n, json: conn, bytes: undefined });
  assert.deepEqual(h.cancel(big + 1n), { value: false });
  const late = new FakeConnection();
  first.resolve(late);
  await setImmediate();
  assert.deepEqual(late.closes, [[0, ""]]);
  assert.equal(late.frees, 1);
  assert.equal(late.watches, 0);
  assert.equal(peer.watches, 1);
  assert.equal(peer.closes.length, 0);
  assert.equal(h.wait(), 0n);
  h.stop();
});

test("iroh one native close watch serves all callers, releases children and keeps Gone until forget", async () => {
  const { h, peer, link, invoke } = meshHost();
  await link();
  await invoke("conn.openBi", conn, sid);
  h.send(big, "conn.closed", conn);
  h.send(big + 1n, "conn.closed", conn);
  assert.equal(peer.watches, 1);
  peer.gone.resolve(remote);
  await setImmediate();
  for (const id of [big, big + 1n]) assert.deepEqual(h.take(), { id, json: remote, bytes: undefined });
  assert.deepEqual(peer.stream.resets, [0]);
  assert.equal(peer.stream.frees, 1);
  assert.equal(peer.frees, 1);
  assert.deepEqual(h.ask("conn.remoteId", conn), { value: addr.id });
  assert.deepEqual(h.ask("conn.closeReason", conn), { value: remote });
  assert.deepEqual(h.ask("conn.stats", conn), { value: stats });
  assert.deepEqual(h.ask("conn.paths", conn), { value: [] });
  await invoke("conn.closed", conn, remote);
  await invoke("conn.acceptBi", conn, { end: true });
  h.send(big, "conn.openBi", conn);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "connection closed" });
  await invoke("conn.close", { ...conn, forget: true });
  assert.deepEqual(h.ask("conn.remoteId", conn), { error: "no handle" });
  assert.equal(peer.watches, 1);
  assert.deepEqual(peer.closes, []);
  h.stop();
});

for (const finishFirst of [false, true]) {
  test(`iroh bidirectional stream keeps the other half (finish first=${finishFirst})`, async () => {
    const { h, peer, link, invoke } = meshHost();
    await link();
    await invoke("conn.acceptBi", conn, sid);
    peer.acceptBi = async () => null;
    await invoke("conn.acceptBi", conn, { end: true });
    await invoke("istream.tap", { ...sid, call: 22, cursor: true }, { tapped: false }, key);
    await invoke("istream.receiveMediaDatagrams", { ...sid, token: 1 }, false);
    const stream = peer.stream;
    stream.reads.push(new Uint8Array(), key, null);
    const read = async () => {
      await invoke("istream.read", sid, {}, undefined, []);
      await invoke("istream.read", sid, {}, undefined, [...key]);
      await invoke("istream.read", sid, { end: true });
    };
    const write = async () => {
      await invoke("istream.write", sid, {}, key);
      await invoke("istream.write", sid, {}, new Uint8Array());
      assert.deepEqual(stream.writes, [key, new Uint8Array()]);
      await invoke("istream.finish", sid);
      assert.equal(stream.finishes, 1);
    };
    await (finishFirst ? write() : read());
    assert.equal(stream.frees, 0);
    await (finishFirst ? read() : write());
    assert.equal(stream.frees, 1);
    await invoke("istream.reset", sid);
    assert.deepEqual(stream.resets, []);
    h.stop();
  });
}

test("iroh uni measurement waits for stopped after finish and keeps code zero distinct from null", async () => {
  const { h, peer, link, invoke } = meshHost();
  await link();
  for (const code of [0, null, 332]) {
    const stream = peer.stream = new FakeStream();
    stream.stopped = async () => code;
    const id = { id: code === 0 ? 3 : code === null ? 4 : 5 };
    await invoke("conn.openUni", conn, id);
    await invoke("istream.read", id, { end: true });
    await invoke("istream.finish", id);
    assert.equal(stream.frees, 0);
    await invoke("istream.stopped", id, { code });
    assert.equal(stream.frees, 1);
  }
  h.stop();
});

test("iroh reset wakes a blocked read, rejects pending writes and ignores late results", async () => {
  const { h, peer, link, invoke } = meshHost();
  await link();
  await invoke("conn.openBi", conn, sid);
  const read = deferred<Uint8Array>(), write = deferred<void>();
  peer.stream.read = () => read.promise;
  peer.stream.write = () => write.promise;
  h.send(big, "istream.read", sid);
  h.send(big + 1n, "istream.write", sid, key);
  assert.deepEqual(h.cancel(big), { value: false });
  h.send(big + 2n, "istream.reset", { ...sid, code: 7 });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: { end: true }, bytes: undefined });
  assert.deepEqual(h.take(), { id: big + 1n, error: "handle closed" });
  assert.deepEqual(h.take(), { id: big + 2n, json: {}, bytes: undefined });
  await invoke("istream.reset", sid);
  read.resolve(key);
  write.reject(new Error(relay));
  await setImmediate();
  assert.deepEqual(peer.stream.resets, [7]);
  assert.equal(peer.stream.frees, 1);
  assert.equal(h.wait(), 0n);
  h.stop();
});

test("iroh connection close invalidates pending stream opens and resets their late results", async () => {
  const { h, peer, link, invoke } = meshHost();
  await link();
  const opening = deferred<FakeStream>(), accepting = deferred<FakeStream>();
  peer.openBi = () => opening.promise;
  peer.acceptBi = () => accepting.promise;
  h.send(big, "conn.openBi", conn);
  h.send(big + 1n, "conn.acceptBi", conn);
  h.send(big + 2n, "conn.close", { ...conn, code: 9, reason: "retire" });
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "handle closed" });
  assert.deepEqual(h.take(), { id: big + 1n, json: { end: true }, bytes: undefined });
  assert.deepEqual(h.take(), { id: big + 2n, json: {}, bytes: undefined });
  const a = new FakeStream(), b = new FakeStream();
  opening.resolve(a);
  accepting.resolve(b);
  await setImmediate();
  for (const s of [a, b]) {
    assert.deepEqual(s.resets, [0]);
    assert.equal(s.frees, 1);
  }
  assert.equal(h.wait(), 0n);
  assert.deepEqual(peer.closes, [[9, "retire"]]);
  await invoke("conn.closed", conn, { kind: "local", reason: "" });
  await invoke("conn.close", { ...conn, forget: true });
  assert.equal(peer.frees, 1);
  h.stop();
});

test("iroh endpoint close joins callers, cancels dials and leaves Unbound until forget", async () => {
  const { h, endpoint, peer, link, invoke } = meshHost();
  await link();
  await invoke("conn.openBi", conn, sid);
  const dialing = deferred<FakeConnection>(), closing = deferred<void>();
  let closes = 0, cancelled = false;
  endpoint.close = () => { closes++; return closing.promise };
  endpoint.connect = (_addr, _alpn, _extra, givenUp) => {
    void givenUp.then(() => { cancelled = true });
    return dialing.promise;
  };
  h.send(big, "iroh.connect", dial, abc);
  h.send(big + 1n, "iroh.close", handle);
  h.send(big + 2n, "iroh.close", handle);
  await setImmediate();
  assert.equal(cancelled, true);
  assert.equal(closes, 1);
  assert.deepEqual(h.take(), { id: big, error: "handle closed" });
  assert.equal(h.wait(), 0n);
  assert.deepEqual(peer.stream.resets, [0]);
  assert.equal(peer.closes.length, 1);
  assert.deepEqual(h.ask("iroh.relayStatus", handle), { value: [] });
  const late = new FakeConnection();
  dialing.resolve(late);
  closing.resolve();
  await setImmediate();
  for (const id of [big + 1n, big + 2n]) assert.deepEqual(h.take(), { id, json: {}, bytes: undefined });
  assert.equal(late.frees, 1);
  assert.deepEqual(h.ask("iroh.endpointId", handle), { value: endpoint.id() });
  assert.deepEqual(h.ask("iroh.addAddr", dial), { value: null });
  await invoke("iroh.networkChange", handle);
  await invoke("iroh.setRelayEntries", { ...handle, entries: [] });
  h.send(big, "iroh.connect", dial, key);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, error: "endpoint closed" });
  await invoke("iroh.close", { ...handle, forget: true });
  assert.deepEqual(h.ask("iroh.endpointId", handle), { error: "no handle" });
  h.stop();
});

test("iroh parent and stream operations stay isolated across simultaneous connections", async () => {
  const { h, endpoint, peer, link, invoke } = meshHost();
  await link();
  await invoke("conn.openBi", conn, sid);
  const second = new FakeConnection();
  endpoint.connect = async () => second;
  await invoke("iroh.connect", dial, { id: 4 }, key);
  await invoke("conn.openBi", { id: 4 }, { id: 5 });
  await invoke("conn.close", { ...conn, forget: true });
  assert.deepEqual(peer.stream.resets, [0]);
  assert.equal(peer.frees, 1);
  assert.deepEqual(h.ask("conn.remoteId", conn), { error: "no handle" });
  await invoke("istream.write", { id: 5 }, {}, key);
  assert.deepEqual(second.stream.writes, [key]);
  assert.equal(second.closes.length, 0);
  assert.deepEqual(second.stream.resets, []);
  h.stop();
  assert.deepEqual(second.stream.resets, [0]);
});

test("iroh shutdown discards late binds, connections and streams before same-id restart", async t => {
  const { h, module, peer, endpoint, link, calls } = meshHost();
  const issued = t.mock.method(h.pending, "issued");
  await link();
  const binding = deferred<typeof endpoint>(), dialing = deferred<FakeConnection>(), opening = deferred<FakeStream>();
  const late = meshHost();
  module.bind = () => binding.promise;
  endpoint.connect = () => dialing.promise;
  peer.openUni = () => opening.promise;
  h.send(big, "iroh.bind", bind, key);
  h.send(big + 1n, "iroh.connect", dial, abc);
  h.send(big + 2n, "conn.openUni", conn);
  h.send(big + 3n, "conn.closed", conn);
  await setImmediate();
  const beforeShutdown = calls.length;
  h.shutdown();
  h.start();
  const wakes = h.wakes();
  const next = meshHost();
  const resumed = deferred<typeof endpoint>();
  module.bind = () => resumed.promise;
  h.send(big, "iroh.bind", bind, key);
  binding.resolve(late.endpoint);
  dialing.resolve(late.peer);
  opening.resolve(late.peer.stream);
  await setImmediate();
  assert.deepEqual(late.calls, [["close"], ["free"]]);
  assert.equal(late.peer.frees, 1);
  assert.deepEqual(late.peer.stream.resets, [0]);
  assert.equal(late.peer.stream.frees, 1);
  assert.equal(issued.mock.callCount(), 0);
  const after = calls.slice(beforeShutdown);
  assert.equal(after.length, 3);
  assert.deepEqual(after.filter(([op]) => op !== "load"), [["close"], ["free"]]);
  assert.deepEqual(after.filter(([op]) => op === "load"), [["load"]]);
  assert.equal(h.wakes(), wakes);
  assert.equal(h.wait(), 0n);
  assert.deepEqual(h.ask("conn.remoteId", conn), { error: "no handle" });
  resumed.resolve(next.endpoint);
  await setImmediate();
  assert.deepEqual(h.take(), { id: big, json: { id: 3 }, bytes: undefined });
  h.stop();
  late.h.stop();
  next.h.stop();
});

test("iroh shutdown before lazy loader resolution never binds a retired key", async () => {
  const { module, calls, h: other } = meshHost();
  const loaded = deferred<typeof module>();
  const h = host(unused, false, undefined, () => loaded.promise);
  h.send(big, "iroh.bind", bind, key);
  h.stop();
  h.start();
  loaded.resolve(module);
  await setImmediate();
  assert.equal(calls.length, 0);
  assert.equal(h.wait(), 0n);
  assert.equal(h.wakes(), 0);
  h.stop();
  other.stop();
});

test("sql.open and sql.delete succeed synchronously without JSPI when pool capacity is pre-reserved", () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const length = () => new DataView(memory.buffer, 512, 8);
  const files = new Map<string, { rows: string[]; closed: boolean; failClose?: boolean }>();
  const deleted: string[] = [];
  const shell = pionShell({
    suspending: false, view, free: unused, alloc: () => 1024n,
    cstr(ptr) {
      const tail = new Uint8Array(memory.buffer, Number(ptr));
      return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
    },
    answer(bytes, out) {
      length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
      if (!bytes) return 0n;
      view(544n, BigInt(bytes.length)).set(bytes);
      return 544n;
    },
  }, "x", { get: unused, set: unused, delete: unused }, name => {
    let file = files.get(name);
    if (!file) { file = { rows: [], closed: false }; files.set(name, file) }
    file.closed = false;
    return {
      beginStep: () => ({ done: null }),
      endStep: () => ({ steps: 0 }),
      stepPreempted: null,
      execWithin: () => ({ done: undefined }),
      exec(sql) { file!.rows.push(sql) },
      run: () => 1,
      all: () => file!.rows.map(r => [r]),
      runWithin: () => ({ done: 1 }),
      allWithin: () => ({ done: [] }),
      inTransaction: () => false,
      close() {
        if (file!.failClose) throw new Error("close boom");
        file!.closed = true;
      },
    };
  }, { totalCalls: 0, totalUs: 0, turn: unused, table: unused }, () => {}, undefined, {
    deleteDatabase(_mem, dir, name) {
      assert.equal(dir, "x");
      deleted.push(name);
      files.delete(name);
    },
  });
  const sh = shell.imports;
  view(8n, 2n).set(encode("x\0"));
  assert.equal(sh.bsh_start(8n), 1);
  const ask = (op: string, args: unknown) => {
    const opBytes = encode(op + "\0");
    const argBytes = encode(JSON.stringify(args));
    view(64n, BigInt(opBytes.length)).set(opBytes);
    view(128n, BigInt(argBytes.length)).set(argBytes);
    const ptr = sh.bsh_ask(64n, 128n, BigInt(argBytes.length), 512n);
    assert.equal(typeof ptr, "bigint");
    const n = Number(length().getBigInt64(0, true));
    return JSON.parse(new TextDecoder().decode(view(ptr as bigint, BigInt(n))));
  };

  // Open persistent account DB synchronously without JSPI, write, close, delete, and reopen cleanly.
  const opened = ask("sql.open", { name: "account-alice" });
  assert.deepEqual(opened, { value: { id: 1 } });
  assert.deepEqual(ask("sql.exec", { id: 1, sql: "SEED" }), { value: null });
  assert.deepEqual(ask("sql.delete", { name: "account-alice" }), { error: "Database already open" });
  assert.deepEqual(ask("sql.close", { id: 1 }), { value: null });
  assert.deepEqual(ask("sql.delete", { name: "account-alice" }), { value: null });
  assert.deepEqual(deleted, ["account-alice"]);
  const reopened = ask("sql.open", { name: "account-alice" });
  assert.deepEqual(reopened, { value: { id: 2 } });
  assert.deepEqual(ask("sql.all", { id: 2, sql: "SELECT" }), { value: [] });

  // Failed close poisons subsequent open/delete for that name even without JSPI.
  files.get("account-alice")!.failClose = true;
  assert.deepEqual(ask("sql.close", { id: 2 }), { error: "close boom" });
  assert.deepEqual(ask("sql.delete", { name: "account-alice" }), { error: "Database close failed" });
  assert.deepEqual(ask("sql.open", { name: "account-alice" }), { error: "Database close failed" });
  sh.bsh_stop();
});

test("async sql.open still rejects cleanly without JSPI and closes the late handle", async () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
  const length = () => new DataView(memory.buffer, 512, 8);
  let closed = false;
  const late = deferred<{ close(): void }>();
  const shell = pionShell({
    suspending: false, view, free: unused, alloc: () => 1024n,
    cstr(ptr) {
      const tail = new Uint8Array(memory.buffer, Number(ptr));
      return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
    },
    answer(bytes, out) {
      length().setBigInt64(0, BigInt(bytes?.length ?? 0), true);
      if (!bytes) return 0n;
      view(544n, BigInt(bytes.length)).set(bytes);
      return 544n;
    },
  }, "x", { get: unused, set: unused, delete: unused }, () => late.promise as never,
  { totalCalls: 0, totalUs: 0, turn: unused, table: unused }, () => {});
  const sh = shell.imports;
  view(8n, 2n).set(encode("x\0"));
  assert.equal(sh.bsh_start(8n), 1);
  const opBytes = encode("sql.open\0");
  const argBytes = encode(JSON.stringify({ name: "account-bob" }));
  view(64n, BigInt(opBytes.length)).set(opBytes);
  view(128n, BigInt(argBytes.length)).set(argBytes);
  const ptr = sh.bsh_ask(64n, 128n, BigInt(argBytes.length), 512n);
  const n = Number(length().getBigInt64(0, true));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(view(ptr as bigint, BigInt(n)))), {
    error: "Asynchronous database opens require JSPI",
  });
  late.resolve({ close() { closed = true } });
  await setImmediate();
  assert.equal(closed, true);
  sh.bsh_stop();
});

// A core of four exports whose send calls the runtime's import `boom` (written out byte by byte: no wat2wasm here).
function boomCore(): Uint8Array<ArrayBuffer> {
  const leb = (n: number) => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out };
  const name = (text: string) => [...leb(text.length), ...new TextEncoder().encode(text)];
  const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
  const vec = (items: number[][]) => [...leb(items.length), ...items.flat()];
  const I32 = 0x7f, I64 = 0x7e;
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([[0x60, 0, 0], [0x60, 5, I64, I64, I64, I64, I32, 1, I32], [0x60, 4, I64, I64, I64, I64, 0], [0x60, 0, 1, I64]])),
    ...section(2, vec([[...name("pion_rt"), ...name("boom"), 0x00, 0]])),
    ...section(3, vec([[1], [2], [3], [0]])),
    ...section(5, vec([[0x00, 1]])),
    ...section(7, vec([
      [...name("memory"), 0x02, 0],
      [...name("pion_core_runtime_start"), 0x00, 1],
      [...name("pion_core_runtime_send"), 0x00, 2],
      [...name("pion_core_runtime_on_wake"), 0x00, 3],
      [...name("pion_core_runtime_stop"), 0x00, 4],
    ])),
    ...section(10, vec([
      [4, 0, 0x41, 1, 0x0b], // start: 1
      [4, 0, 0x10, 0, 0x0b], // send: boom()
      [4, 0, 0x42, 0x7f, 0x0b], // on_wake: -1, nothing scheduled
      [2, 0, 0x0b], // stop
    ])),
  ]);
}

test("a host import throwing a plain Error out of a live core is fatal, never a zombie holding the lock", async t => {
  const wasm = boomCore();
  t.mock.method(globalThis, "fetch", async () => new Response(wasm, { headers: { "content-type": "application/wasm" } }));
  t.mock.method(console, "error", () => {}); // Node has no OPFS pool: the databases are in memory
  const g = globalThis as { __boomRuntime?: unknown };
  g.__boomRuntime = () => {
    let top = 1024n;
    return {
      imports: { pion_rt: {
        pion_ptr_alloc(size: bigint) { const at = top; top += (size + 7n) & ~7n; return at },
        pion_ptr_free() {},
        pion_rc_inc() {},
        pion_rc_dec() {},
        boom() { throw new Error("boom") },
      } },
      bindExports() {},
    };
  };
  t.after(() => { delete g.__boomRuntime });
  const fatal = Promise.withResolvers<[string, unknown]>();
  const reports: Error[] = [];
  const web = await startPionWeb({
    emit: () => {},
    testChannel: true,
    onFatal: (reason, error) => fatal.resolve([reason, error]),
    onReport: error => { reports.push(error) },
    dir: "boom-core",
    origin: "https://example.com",
    urls: { wasmUrl: "https://example.com/core.wasm", rtUrl: "data:text/javascript,export const createPionRuntime = () => globalThis.__boomRuntime()" },
  });
  const client = web.connect();
  web.receive(client, { id: 1, call: "client.ping" });
  const [reason, error] = await fatal.promise;
  assert.equal((error as Error).message, "boom");
  assert.match(reason, /boom/);
  assert.deepEqual(reports, []);
  await web.stop().catch(() => {});
});

test("without an OPFS pool the owner keeps its databases in memory rather than refusing them", async t => {
  t.mock.method(console, "error", () => {}); // Node has no OPFS pool
  const owner = pionSqliteOwner("no-pool");
  let stopped = 0;
  owner.bind(async () => { stopped++ }, () => {});
  const held = await owner.startHeld();
  assert.equal(held.sqlite?.hasPool, false);
  const db = await owner.open("account-lin");
  db.exec("CREATE TABLE t (v TEXT)");
  assert.equal(db.run("INSERT INTO t VALUES (?)", ["kept"]), 1);
  assert.deepEqual(db.all("SELECT v FROM t"), [["kept"]]);
  db.close();
  const kept = await owner.open("drive-kept");
  kept.close();
  assert.throws(() => owner.open("../escape"), /Invalid Pion database name/);
  await held.close();
  assert.equal(stopped, 1);
});

test("startPionWeb preserves call routing across progress value events until ok or error", async t => {
  const wasm = boomCore();
  t.mock.method(globalThis, "fetch", async () => new Response(wasm, { headers: { "content-type": "application/wasm" } }));
  t.mock.method(console, "error", () => {});
  const g = globalThis as { __progressRuntime?: unknown };
  let coreEmit: ((json: bigint, len: bigint, bytes: bigint, blen: bigint) => number) | undefined;
  let coreMem: WebAssembly.Memory | undefined;
  let top = 1024n;
  g.__progressRuntime = () => ({
    imports: { pion_rt: {
      pion_ptr_alloc(size: bigint) { const at = top; top += (size + 7n) & ~7n; return at },
      pion_ptr_free() {},
      pion_rc_inc() {},
      pion_rc_dec() {},
      boom() {},
    } },
    bindExports(exports: { memory?: WebAssembly.Memory }) {
      coreMem = exports.memory;
    },
  });
  const origInstantiate = WebAssembly.instantiate;
  t.mock.method(WebAssembly, "instantiate", async (mod: WebAssembly.Module, imports: WebAssembly.Imports) => {
    const res = await origInstantiate(mod, imports) as unknown as WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance;
    const ns = Object.values(imports ?? {}).find(x => x && typeof x === "object" && "mb_core_emit" in x) as Record<string, unknown> | undefined;
    if (ns) coreEmit = ns.mb_core_emit as typeof coreEmit;
    return res as WebAssembly.Instance;
  });
  t.after(() => {
    delete g.__progressRuntime;
  });
  const emitted: unknown[] = [];
  const web = await startPionWeb({
    emit: (_client, message) => emitted.push(message),
    testChannel: true,
    onFatal: (_reason, error) => { throw error },
    dir: "progress-core",
    origin: "https://example.com",
    urls: { wasmUrl: "https://example.com/core.wasm", rtUrl: "data:text/javascript,export const createPionRuntime = () => globalThis.__progressRuntime()" },
  });
  const client = web.connect();
  web.receive(client, { id: 42, call: "station.file", params: { path: "/a" } });
  await setImmediate();
  const encoder = new TextEncoder();
  const emitFrame = (frame: unknown) => {
    const encoded = encoder.encode(JSON.stringify(frame));
    new Uint8Array(coreMem!.buffer, 256, encoded.length).set(encoded);
    coreEmit!(256n, BigInt(encoded.length), 0n, 0n);
  };
  emitFrame({ id: 1, value: { loaded: 0, total: 100 } });
  emitFrame({ id: 1, value: { loaded: 50, total: 100 } });
  emitFrame({ id: 1, ok: { type: "image/png", total: 100 } });
  emitFrame({ id: 1, ok: { type: "image/png", total: 100 } });
  assert.deepEqual(emitted, [
    { id: 42, value: { loaded: 0, total: 100 } },
    { id: 42, value: { loaded: 50, total: 100 } },
    { id: 42, ok: { type: "image/png", total: 100 } },
  ]);
  await web.stop().catch(() => {});
});

test("pionShell supports crypto.mldsa87Keygen, Sign, and Verify for Hub identity", () => {
  const s = host(() => undefined, false);
  const generated = s.ask("crypto.mldsa87Keygen", {});
  assert.equal(typeof generated.value?.seed, "string");
  assert.equal(generated.value.seed.length, 64);
  assert.equal(typeof generated.value?.publicKey, "string");
  assert.equal(generated.value.publicKey.length, 2592 * 2);

  const deterministic = s.ask("crypto.mldsa87Keygen", { seed: generated.value.seed });
  assert.deepEqual(deterministic, generated);

  const message = "6d6f6e6f69642d687562";
  const signed = s.ask("crypto.mldsa87Sign", { seed: generated.value.seed, message });
  assert.equal(typeof signed.value?.signature, "string");
  assert.equal(signed.value.signature.length, 4627 * 2);

  const ok = s.ask("crypto.mldsa87Verify", {
    publicKey: generated.value.publicKey,
    message,
    signature: signed.value.signature,
  });
  assert.deepEqual(ok, { value: { ok: true } });

  const bad = s.ask("crypto.mldsa87Verify", {
    publicKey: generated.value.publicKey,
    message: "00",
    signature: signed.value.signature,
  });
  assert.deepEqual(bad, { value: { ok: false } });
  const badSeed = s.ask("crypto.mldsa87Keygen", { seed: "00" });
  assert.match(String(badSeed.error), /seed must be 32 bytes/);
});

test("pionShell supports crypto.mlkem768 Public, ValidatePublic, Encapsulate, and Decapsulate", () => {
  const s = host(() => undefined, false);
  const seed = "11".repeat(64);
  const pub = s.ask("crypto.mlkem768Public", { seed });
  assert.equal(typeof pub.value?.publicKey, "string");
  assert.equal(pub.value.publicKey.length, 1184 * 2);
  assert.deepEqual(s.ask("crypto.mlkem768ValidatePublic", { publicKey: pub.value.publicKey }), { value: { ok: true } });
  assert.deepEqual(s.ask("crypto.mlkem768ValidatePublic", { publicKey: "ff".repeat(1184) }), { value: { ok: false } });
  const enc = s.ask("crypto.mlkem768Encapsulate", { publicKey: pub.value.publicKey, coins: "22".repeat(32) });
  assert.equal(enc.value.ciphertext.length, 1088 * 2);
  assert.equal(enc.value.sharedSecret.length, 32 * 2);
  const dec = s.ask("crypto.mlkem768Decapsulate", { seed, ciphertext: enc.value.ciphertext });
  assert.deepEqual(dec, { value: { sharedSecret: enc.value.sharedSecret } });
});

test("pionShell supports zstd.unpack and streaming zstd.open/push/close across frame and block boundaries", async () => {
  const s = host(() => undefined, false);
  const plain = new TextEncoder().encode("hello zstd ".repeat(400));
  const packed = new Uint8Array(zstdCompressSync(plain));
  s.send(1n, "zstd.unpack", { most: plain.length }, packed);
  const unpacked = s.take();
  assert.deepEqual(unpacked.bytes, [...plain]);

  // Truncated frame fails zstd.unpack
  s.send(2n, "zstd.unpack", { most: plain.length }, packed.subarray(0, packed.length - 1));
  const truncated = s.take();
  assert.match(String(truncated.error), /truncated zstd frame/);

  // Exceeding most fails zstd.unpack
  s.send(3n, "zstd.unpack", { most: plain.length - 1 }, packed);
  const oversized = s.take();
  assert.match(String(oversized.error), /more than/);

  // Streaming zstd.open / zstd.push / zstd.close across arbitrary byte chunks + concatenated multi-frame
  s.send(4n, "zstd.open", {});
  const opened = s.take();
  const handle = opened.json.id as number;
  const twoFrames = new Uint8Array(packed.length * 2);
  twoFrames.set(packed, 0);
  twoFrames.set(packed, packed.length);
  const collected: number[] = [];
  let lastWhole = false;
  let seq = 5n;
  for (let i = 0; i < twoFrames.length; i += 7) {
    const piece = twoFrames.subarray(i, Math.min(i + 7, twoFrames.length));
    s.send(seq++, "zstd.push", { id: handle, most: plain.length * 2 }, piece);
    const ans = s.take();
    assert.equal(ans.error, undefined);
    lastWhole = Boolean(ans.json.whole);
    if (ans.bytes) collected.push(...ans.bytes);
    if (i + 7 < packed.length) assert.equal(lastWhole, false);
  }
  assert.equal(lastWhole, true);
  assert.deepEqual(collected, [...plain, ...plain]);

  s.send(seq++, "zstd.close", { id: handle });
  assert.deepEqual(s.take().json, {});

  // Flushed mid-frame SSE-like streaming emits decoded bytes immediately while whole=false
  const streamChunks: Uint8Array[] = [];
  const z = createZstdCompress({
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  });
  z.on("data", (c: Buffer) => streamChunks.push(new Uint8Array(c)));
  await new Promise<void>((resolve) => {
    z.write("event: msg\ndata: first\n\n");
    z.flush(zlibConstants.ZSTD_e_flush, resolve);
  });
  const firstFlushed = Buffer.concat(streamChunks);
  streamChunks.length = 0;
  s.send(seq++, "zstd.open", {});
  const h2 = s.take().json.id as number;
  s.send(seq++, "zstd.push", { id: h2, most: 1024 * 1024 }, new Uint8Array(firstFlushed));
  const part1 = s.take();
  assert.equal(part1.json.whole, false);
  assert.equal(new TextDecoder().decode(new Uint8Array(part1.bytes ?? [])), "event: msg\ndata: first\n\n");

  await new Promise<void>((resolve) => {
    z.once("end", resolve);
    z.write("event: msg\ndata: second\n\n");
    z.end();
  });
  const finalChunk = Buffer.concat(streamChunks);
  s.send(seq++, "zstd.push", { id: h2, most: 1024 * 1024 }, new Uint8Array(finalChunk));
  const part2 = s.take();
  assert.equal(part2.json.whole, true);
  assert.equal(new TextDecoder().decode(new Uint8Array(part2.bytes ?? [])), "event: msg\ndata: second\n\n");
  s.send(seq++, "zstd.close", { id: h2 });
  assert.deepEqual(s.take().json, {});
});

// A minimal Wasm core that delegates start/send/on_wake/stop to JS hooks via pion_rt imports so
// startPionWeb's composer hostBytes, picked-file isolation, and pion_core_picked_{read,hash,release}
// can be tested without compiling the full Pion Wasm core.
function hookCore(): Uint8Array<ArrayBuffer> {
  const leb = (n: number) => { const out: number[] = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return out };
  const name = (text: string) => [...leb(text.length), ...new TextEncoder().encode(text)];
  const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
  const vec = (items: number[][]) => [...leb(items.length), ...items.flat()];
  const I32 = 0x7f, I64 = 0x7e;
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec([
      [0x60, 5, I64, I64, I64, I64, I32, 1, I32], // 0: start
      [0x60, 4, I64, I64, I64, I64, 0],          // 1: send
      [0x60, 0, 1, I64],                         // 2: on_wake
      [0x60, 0, 0],                              // 3: stop
    ])),
    ...section(2, vec([
      [...name("pion_rt"), ...name("hook_start"), 0x00, 0],
      [...name("pion_rt"), ...name("hook_send"), 0x00, 1],
      [...name("pion_rt"), ...name("hook_wake"), 0x00, 2],
      [...name("pion_rt"), ...name("hook_stop"), 0x00, 3],
    ])),
    ...section(3, vec([[0], [1], [2], [3]])),
    ...section(5, vec([[0x00, 1]])),
    ...section(7, vec([
      [...name("memory"), 0x02, 0],
      [...name("pion_core_runtime_start"), 0x00, 4],
      [...name("pion_core_runtime_send"), 0x00, 5],
      [...name("pion_core_runtime_on_wake"), 0x00, 6],
      [...name("pion_core_runtime_stop"), 0x00, 7],
    ])),
    ...section(10, vec([
      [14, 0, 0x20, 0, 0x20, 1, 0x20, 2, 0x20, 3, 0x20, 4, 0x10, 0, 0x0b], // start -> hook_start
      [12, 0, 0x20, 0, 0x20, 1, 0x20, 2, 0x20, 3, 0x10, 1, 0x0b],          // send -> hook_send
      [4, 0, 0x10, 2, 0x0b],                                              // on_wake -> hook_wake
      [4, 0, 0x10, 3, 0x0b],                                              // stop -> hook_stop
    ])),
  ]);
}

function decodeSecureFrame(raw: Uint8Array): { id: bigint; kind: number; text: string; bytes: Uint8Array } {
  const head = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const id = head.getBigInt64(0, true);
  const kind = raw[8]!;
  const tn = head.getUint32(9, true);
  const text = new TextDecoder().decode(raw.subarray(13, 13 + tn));
  const bytes = raw.subarray(13 + tn).slice();
  return { id, kind, text, bytes };
}

test("startPionWeb preserves composer hostBytes, isolates hostFile per client, and serves picked read/hash/release", async t => {
  const wasm = hookCore();
  t.mock.method(globalThis, "fetch", async () => new Response(wasm, { headers: { "content-type": "application/wasm" } }));
  t.mock.method(console, "error", () => {});

  type Sent = { json: Record<string, unknown>; bytes: Uint8Array | null };
  type Frame = { id: bigint; kind: number; text: string; bytes: Uint8Array };
  const sends: Sent[] = [];
  const sendWaiters: Array<{ count: number; resolve: () => void }> = [];
  const waitSends = (count: number) => sends.length >= count
    ? Promise.resolve()
    : new Promise<void>(resolve => sendWaiters.push({ count, resolve }));
  const frames = new Map<bigint, Frame>();
  const frameWaiters = new Map<bigint, (frame: Frame) => void>();
  const waitFrame = (id: bigint) => {
    const existing = frames.get(id);
    if (existing) return Promise.resolve(existing);
    return new Promise<Frame>(resolve => frameWaiters.set(id, resolve));
  };
  const emitted: [number, unknown][] = [];
  type HookApi = {
    pion_ptr_alloc(size: bigint): bigint;
    pion_ptr_free(): void;
    pion_rc_inc(): void;
    pion_rc_dec(): void;
    pion_core_secure_open(dptr: bigint, dlen: bigint): number;
    pion_core_secure_take(outPtr: bigint): bigint;
    pion_core_secure_close(): void;
    pion_core_picked_hash(id: bigint, file: number): void;
    pion_core_picked_read(id: bigint, file: number, start: bigint, end: bigint): void;
    pion_core_picked_release(id: bigint, file: number): void;
    mb_core_emit(jptr: bigint, jlen: bigint, bptr: bigint, blen: bigint): number;
    hook_start(dptr: bigint, dlen: bigint): number;
    hook_send(jptr: bigint, jlen: bigint, bptr: bigint, blen: bigint): void;
    hook_wake(): bigint;
    hook_stop(): void;
  };
  let api!: HookApi;
  let memory!: WebAssembly.Memory;

  const g = globalThis as { __hookRuntime?: unknown };
  g.__hookRuntime = () => {
    let top = 1024n;
    const rt = {
      imports: {
        pion_rt: {
          pion_ptr_alloc(size: bigint) { const at = top; top += (size + 7n) & ~7n; return at },
          pion_ptr_free() {},
          pion_rc_inc() {},
          pion_rc_dec() {},
          hook_start(dptr: bigint, dlen: bigint) {
            return api.pion_core_secure_open(dptr, dlen);
          },
          hook_send(jptr: bigint, jlen: bigint, bptr: bigint, blen: bigint) {
            const text = new TextDecoder().decode(new Uint8Array(memory.buffer, Number(jptr), Number(jlen)));
            const bytes = bptr === 0n ? null : new Uint8Array(memory.buffer, Number(bptr), Number(blen)).slice();
            sends.push({ json: JSON.parse(text), bytes });
            for (let i = sendWaiters.length - 1; i >= 0; i--) {
              if (sends.length >= sendWaiters[i]!.count) sendWaiters.splice(i, 1)[0]!.resolve();
            }
          },
          hook_wake() {
            while (true) {
              const outPtr = 512n;
              const p = api.pion_core_secure_take(outPtr);
              const n = Number(new DataView(memory.buffer, Number(outPtr), 8).getBigInt64(0, true));
              if (p === 0n) break;
              const frame = decodeSecureFrame(new Uint8Array(memory.buffer, Number(p), n).slice());
              frames.set(frame.id, frame);
              const waiter = frameWaiters.get(frame.id);
              if (waiter) {
                frameWaiters.delete(frame.id);
                waiter(frame);
              }
            }
            return -1n;
          },
          hook_stop() {
            api.pion_core_secure_close();
          },
        } as unknown as HookApi,
      },
      bindExports(exports: { memory: WebAssembly.Memory }) {
        memory = exports.memory;
      },
    };
    api = rt.imports.pion_rt;
    return rt;
  };
  t.after(() => { delete g.__hookRuntime });

  const web = await startPionWeb({
    emit: (client, message) => emitted.push([client, message]),
    testChannel: true,
    onFatal: (reason) => { throw new Error(`unexpected fatal: ${reason}`) },
    dir: "picked-core",
    origin: "https://example.com",
    urls: { wasmUrl: "https://example.com/core.wasm", rtUrl: "data:text/javascript,export const createPionRuntime = () => globalThis.__hookRuntime()" },
  });
  t.after(() => web.stop().catch(() => {}));

  const c1 = web.connect();
  const c2 = web.connect();

  // 1. Pasted screenshot (`composer.add` with `hostBytes` + raw PNG bytes) arrives intact.
  const png = new Uint8Array([137, 80, 78, 71, 13, 10]);
  const baseSends = sends.length;
  web.receive(c1, {
    id: 10,
    call: "composer.add",
    params: {
      key: "ws/st:s1",
      station: "ws/st",
      files: [{ id: "f1", name: "image.png", size: png.length, blob: { hostBytes: [0, png.length], type: "image/png" } }],
    },
  }, png);
  await waitSends(baseSends + 1);
  const pasteCall = sends.at(-1)!;
  assert.equal(pasteCall.json.call, "composer.add");
  assert.deepEqual((pasteCall.json.params as { files: { blob: unknown }[] }).files[0]!.blob, { hostBytes: [0, 6], type: "image/png" });
  assert.deepEqual(pasteCall.bytes, png);

  // 2. Two tabs both using local hostFile: 1 get distinct worker IDs and cannot read each other's files.
  web.receive(c1, {
    id: 11,
    call: "composer.add",
    params: { files: [{ id: "a", name: "a.bin", size: 3, blob: { hostFile: 1, size: 3, type: "application/octet-stream" } }] },
  }, undefined, [[1, new Blob(["abc"])]]);
  web.receive(c2, {
    id: 12,
    call: "composer.add",
    params: { files: [{ id: "b", name: "b.bin", size: 5, blob: { hostFile: 1, size: 5, type: "application/octet-stream" } }] },
  }, undefined, [[1, new Blob(["hello"])]]);
  await waitSends(baseSends + 3);

  const add1 = sends.at(-2)!.json as { id: number; params: { files: { blob: { hostFile: number } }[] } };
  const add2 = sends.at(-1)!.json as { id: number; params: { files: { blob: { hostFile: number } }[] } };
  const wid1 = add1.params.files[0]!.blob.hostFile;
  const wid2 = add2.params.files[0]!.blob.hostFile;
  assert.ok(wid1 > 0 && wid2 > 0 && wid1 !== wid2, `distinct worker IDs: ${wid1}, ${wid2}`);

  // 3. pion_core_picked_hash & pion_core_picked_read serve each client's exact Blob asynchronously.
  api.pion_core_picked_hash(101n, wid1);
  api.pion_core_picked_read(102n, wid1, 1n, 3n);
  api.pion_core_picked_read(103n, wid2, 0n, 5n);
  const [fHash, fRead1, fRead2] = await Promise.all([waitFrame(101n), waitFrame(102n), waitFrame(103n)]);
  assert.equal(fHash.kind, 0);
  assert.deepEqual(JSON.parse(fHash.text), { sha256: hash });
  assert.equal(fRead1.kind, 1);
  assert.equal(new TextDecoder().decode(fRead1.bytes), "bc");
  assert.equal(fRead2.kind, 1);
  assert.equal(new TextDecoder().decode(fRead2.bytes), "hello");

  // 4. pion_core_picked_release frees the entry so later reads fail cleanly.
  api.pion_core_picked_release(104n, wid1);
  assert.equal((await waitFrame(104n)).kind, 0);
  api.pion_core_picked_read(105n, wid1, 0n, 1n);
  assert.equal((await waitFrame(105n)).kind, 2);

  // 5. A rejected composer.add releases its newly registered picked Blob even if core never called picked_release.
  const errPayload = encode(JSON.stringify({ id: add2.id, error: { code: "auth_stale", message: "denied" } }));
  const errPtr = api.pion_ptr_alloc(BigInt(errPayload.length));
  new Uint8Array(memory.buffer, Number(errPtr), errPayload.length).set(errPayload);
  api.mb_core_emit(errPtr, BigInt(errPayload.length), 0n, 0n);
  assert.ok(emitted.some(([client, m]) => client === c2 && (m as { id?: number }).id === 12));
  api.pion_core_picked_read(106n, wid2, 0n, 1n);
  assert.equal((await waitFrame(106n)).kind, 2);

  // 6. Drive uploads reuse worker ID across parts and clean up on client disconnect.
  web.receive(c2, {
    id: 13,
    call: "drive.upload.part",
    params: { offset: 0, length: 4, blob: { hostFile: 9, size: 8, type: "video/mp4" } },
  }, undefined, [[9, new Blob(["01234567"])]]);
  web.receive(c2, {
    id: 14,
    call: "drive.upload.part",
    params: { offset: 4, length: 4, blob: { hostFile: 9, size: 8, type: "video/mp4" } },
  }, undefined, [[9, new Blob(["01234567"])]]);
  await waitSends(baseSends + 5);
  const d1 = (sends.at(-2)!.json.params as { blob: { hostFile: number } }).blob.hostFile;
  const d2 = (sends.at(-1)!.json.params as { blob: { hostFile: number } }).blob.hostFile;
  assert.equal(d1, d2);
  api.pion_core_picked_read(107n, d1, 4n, 8n);
  assert.equal(new TextDecoder().decode((await waitFrame(107n)).bytes), "4567");
  web.disconnect(c2);
  api.pion_core_picked_read(108n, d1, 0n, 4n);
  assert.equal((await waitFrame(108n)).kind, 2);
});
