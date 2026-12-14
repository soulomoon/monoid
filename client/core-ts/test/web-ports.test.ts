import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Queue } from "effect";
import type { WebCore } from "../src/hosts/web.ts";
import { started } from "./station-fixture.ts";
import { checkPorts, ports } from "./web-ports.ts";

test("web clients can reuse ids for subscriptions and streams across reconnects", async t => {
  const { host, core } = await started();
  const route = ports();
  const emit = host.emit.bind(host);
  host.emit = (id, message) => {
    emit(id, message); // FakeHost transfers each whole byte buffer just as the worker does.
    route.emit(id, host.emitted.at(-1)![1]);
  };
  const web: WebCore = {
    connect: () => core.connect({ authHandshake: true, requireCallAuth: true }),
    disconnect: client => core.disconnect(client),
    receive: (client, message, bytes) => core.receiveRaw(client, message, bytes),
  };
  const streams = new Map<string, { queue: Queue.Queue<Uint8Array | null>; body: number[]; closed: boolean }>();
  host.onFetchStream(req => Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Uint8Array | null>();
    if (req.url.includes("/preview/")) {
      const stream = { queue, body: [...(req.body ?? [])], closed: false };
      streams.set(req.url.split("/").at(-1)!, stream);
      yield* Effect.addFinalizer(() => Effect.sync(() => { stream.closed = true }));
    }
    return { status: 200, headers: [], body: { take: Queue.take(queue) } };
  }));
  const open = (client: number, id: number, key: string, marker: number) => web.receive(client, {
    id, call: "station.preview", params: { station: "ws/st", port: 5180, method: "GET", path: "/" + key, stream: true },
  }, Uint8Array.of(marker, 254));
  const write = (key: string, marker: number) => Queue.offerUnsafe(streams.get(key)!.queue, Uint8Array.of(0, marker, 255));
  try {
    const { a, b, connections, reconnect } = await checkPorts(web, route, "inline", () => host.settle());
    open(a, 5, "a", 11);
    open(b, 5, "b", 22);
    await host.settle();
    assert.deepEqual(streams.get("a")!.body, [11, 254]);
    assert.deepEqual(streams.get("b")!.body, [22, 254]);
    write("b", 22);
    write("a", 11);
    await host.settle();
    web.receive(a, { id: 5, cancel: true });
    await host.settle();
    assert.ok(streams.get("a")!.closed && !streams.get("b")!.closed);
    open(a, 6, "old", 33);
    await host.settle();
    assert.equal(streams.get("old")!.closed, false);
    const c = await reconnect();
    assert.equal(streams.get("old")!.closed, true);
    open(c, 6, "new", 44);
    await host.settle();
    write("old", 33);
    write("new", 44);
    write("b", 55);
    await host.settle();
    const { log } = route;
    for (const { client, frame } of log) {
      if (frame.conn !== undefined) assert.equal(frame.conn, connections.get(client));
    }
    const chunks = log.filter(r => r.frame.bytes).map(r => [r.to, r.frame.id, [...r.frame.bytes!]]);
    assert.deepEqual(chunks.filter(([to]) => to === "A"), [["A", 5, [0, 11, 255]]]);
    assert.deepEqual(chunks.filter(([to]) => to === "B"), [["B", 5, [0, 22, 255]], ["B", 5, [0, 55, 255]]]);
    assert.deepEqual(chunks.filter(([to]) => to === "C"), [["C", 6, [0, 44, 255]]]);
    assert.equal(chunks.length, 4);
    assert.deepEqual(log.filter(r => r.frame.error).map(r => [r.client, r.to, r.frame.id, r.frame.error!.code]),
      [[a, "A", 5, "cancelled"], [a, undefined, 6, "cancelled"]]);
    t.diagnostic(JSON.stringify(log.map(({ client, to, frame: m }) => ({
      client, to: to ?? null, id: m.id, keys: Object.keys(m), conn: m.auth?.conn ?? m.conn,
      authGen: m.authGen, from: m.from, same: m.same, code: m.error?.code, bytes: m.bytes && [...m.bytes],
    }))));
    route.disconnect(web, b);
    route.disconnect(web, c);
    await host.settle();
    assert.ok([...streams.values()].every(s => s.closed));
  } finally { await core.close() }
});
