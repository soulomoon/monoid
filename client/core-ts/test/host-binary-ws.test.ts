import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { Effect } from "effect";
import { WebSocket, WebSocketServer } from "ws";
import { HostError, type WsFrame } from "../src/host.ts";
import { Bridge, BridgeHost } from "../src/hosts/bridge.ts";
import { WebHost } from "../src/hosts/web.ts";
import { NodeShell } from "./node-shell.ts";

async function loopback(t: TestContext) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `ws://127.0.0.1:${address.port}/` };
}

for (const platform of ["Node", "Bridge", "Web"] as const) {
  test(`${platform} duplex WebSocket sends and receives mixed frames in order`, async (t) => {
    const native = new NodeShell(".");
    native.bridge = new Bridge(native);
    const host = platform === "Node" ? native.host
      : platform === "Bridge" ? new BridgeHost(native.bridge, "http://unused", false)
      : new WebHost(() => {}, false, async () => { throw new Error("SQLite is unused"); });

    const { server, url } = await loopback(t);

    const payload = Uint8Array.from({ length: 32 * 1024 + 2 }, (_, i) => i % 251).subarray(1, -1);
    const sent: WsFrame[] = ["challenge π", new Uint8Array(), payload, "done"];
    const received: WsFrame[] = [];
    server.on("connection", (socket) => {
      assert.equal(socket.protocol, "hub");
      socket.on("message", (data, binary) => {
        assert.ok(Buffer.isBuffer(data));
        received.push(binary ? Uint8Array.from(data) : data.toString());
        socket.send(data, { binary });
        if (received.length === sent.length) socket.close();
      });
    });

    const echoed = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const socket = yield* host.websocketDuplex(url, ["hub"]);
      for (const frame of sent) yield* socket.send(frame);
      const echoed: WsFrame[] = [];
      for (;;) {
        const frame = yield* socket.take;
        if (frame === null) return echoed;
        echoed.push(frame);
      }
    })), { signal: t.signal });
    assert.deepEqual(received, sent);
    assert.deepEqual(echoed, sent);
  });
}

test("Node duplex WebSocket keeps a copy of bytes until the asynchronous write finishes", async (t) => {
  const { server, url } = await loopback(t);
  const { host } = new NodeShell(".");
  const received = new Promise<Buffer>((resolve) => {
    server.once("connection", (peer) => peer.once("message", (data) => {
      assert.ok(Buffer.isBuffer(data));
      resolve(data);
    }));
  });

  const socketSend = WebSocket.prototype.send;
  const writeReady = Promise.withResolvers<() => void>();
  t.mock.method(WebSocket.prototype, "send", function (this: WebSocket, data: Uint8Array, callback?: (error?: Error) => void) {
    writeReady.resolve(() => socketSend.call(this, data, {}, callback));
  });

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const socket = yield* host.websocketDuplex(url, []);
    const payload = new Uint8Array([0, 17, 0]).subarray(1, 2);
    let finished = false;
    const sending = Effect.runPromise(socket.send(payload)).then(() => { finished = true; });
    const write = yield* Effect.promise(() => writeReady.promise);
    payload[0] = 34;
    assert.equal(finished, false);
    write();
    const bytes = yield* Effect.promise(() => received);
    yield* Effect.promise(() => sending);
    assert.deepEqual([...bytes], [17]);
  })), { signal: t.signal });
});

test("Node duplex WebSocket maps asynchronous write errors to HostError", async (t) => {
  const { url } = await loopback(t);
  const { host } = new NodeShell(".");
  t.mock.method(WebSocket.prototype, "send", (_: string, callback: (error: Error) => void) => {
    queueMicrotask(() => callback(new Error("write failed")));
  });
  const result = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const socket = yield* host.websocketDuplex(url, []);
    return yield* Effect.result(socket.send("test"));
  })), { signal: t.signal });
  assert.equal(result._tag, "Failure");
  assert.ok(result.failure instanceof HostError);
  assert.equal(result.failure.message, "websocket send: write failed");
});

for (const platform of ["Node", "Web"] as const) {
  for (const limit of ["frame count", "UTF-8 bytes"] as const) {
    test(`${platform} duplex WebSocket closes on incoming ${limit} overflow`, async (t) => {
      const { server, url } = await loopback(t);
      const host = platform === "Node" ? new NodeShell(".").host
        : new WebHost(() => {}, false, async () => { throw new Error("SQLite is unused"); });
      const accepted = limit === "frame count" ? 1024 : 16;
      const payload = limit === "frame count" ? new Uint8Array() : "π".repeat(512 * 1024);
      const delivered = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      server.once("connection", (peer) => {
        peer.once("close", () => {
          closed.resolve();
          delivered.resolve();
        });
        // The pong also lets a broken client proceed to the assertion after receiving the burst.
        peer.once("pong", () => delivered.resolve());
        for (let i = 0; i < accepted; i++) peer.send(payload);
        peer.send("over the limit");
        peer.ping();
      });
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const socket = yield* host.websocketDuplex(url, []);
        yield* Effect.promise(() => delivered.promise);
        for (let i = 0; i < accepted; i++) assert.deepEqual(yield* socket.take, payload);
        const result = yield* Effect.result(socket.take);
        assert.equal(result._tag, "Failure");
        assert.ok(result.failure instanceof HostError);
        assert.equal(result.failure.message, "websocket incoming queue overflow");
        yield* Effect.promise(() => closed.promise);
      })), { signal: t.signal });
    });
  }
}

test("Node duplex WebSocket reports a refused upgrade", async (t) => {
  const server = createServer((_request, response) => response.writeHead(403).end());
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { host } = new NodeShell(".");
  await assert.rejects(
    Effect.runPromise(Effect.scoped(host.websocketDuplex(`ws://127.0.0.1:${address.port}/`, [])), { signal: t.signal }),
    /websocket refused \(403\)/,
  );
});
