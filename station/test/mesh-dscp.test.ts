// STILLFAIL_MESH_DSCP (src/mesh/native.ts bindStation, meshDscpOf; src/mesh/hub-client.ts hubDialFor, dscpDial):
// given to the bind and Hub TCP dial as a number (1..63), anything invalid refused rather than left unmarked.
import assert from "node:assert/strict";
import https from "node:https";
import net from "node:net";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import type { Bind, Endpoint } from "../src/mesh/endpoint.ts";
import { dscpDial, hubDialFor, nodeDial } from "../src/mesh/hub-client.ts";
import { bindStation, loadMesh, meshDscpOf } from "../src/mesh/native.ts";
import { makeCa, makeLeaf, pem } from "../src/secret-run/x509.ts";

const options = (): Bind => ({ secretKey: Buffer.alloc(32), alpns: [], relayUrls: [] });

/// What each bind was given.
function recording() {
  const binds: Bind[] = [];
  return { binds, mesh: { bind: async (o: Bind) => (binds.push(o), {} as Endpoint) } };
}

test("the station's bind is given STILLFAIL_MESH_DSCP, and nothing of it where it is not set", async () => {
  const { binds, mesh } = recording();
  await bindStation(mesh, options(), { STILLFAIL_MESH_DSCP: "43" });
  await bindStation(mesh, options(), {});
  assert.equal(binds[0]?.dscp, 43);
  assert.ok(binds[1] !== undefined && !("dscp" in binds[1]));
});

test("a STILLFAIL_MESH_DSCP that is no number fails the bind, said, and binds nothing", async () => {
  const { binds, mesh } = recording();
  for (const dscp of ["", "x", "0x2b", "43 ", "-1", "4.5", "1000"]) {
    await assert.rejects(bindStation(mesh, options(), { STILLFAIL_MESH_DSCP: dscp }), /STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63/);
  }
  for (const dscp of ["0", "64", "255"]) {
    await assert.rejects(bindStation(mesh, options(), { STILLFAIL_MESH_DSCP: dscp }), /must be 1 to 63/);
  }
  assert.equal(binds.length, 0);
});

test("meshDscpOf and hubDialFor require native dialTcpDscp when STILLFAIL_MESH_DSCP is set", () => {
  assert.equal(meshDscpOf({}), undefined);
  assert.equal(meshDscpOf({ STILLFAIL_MESH_DSCP: "43" }), 43);
  assert.equal(hubDialFor({}, {}), nodeDial);
  assert.throws(() => hubDialFor({}, { STILLFAIL_MESH_DSCP: "43" }), /cannot mark Hub TCP sockets with a DSCP/);
  assert.throws(() => hubDialFor({}, { STILLFAIL_MESH_DSCP: "bad" }), /STILLFAIL_MESH_DSCP must be a DSCP, 1 to 63/);
  assert.throws(() => dscpDial(0, async () => 0), /must be 1 to 63/);
  assert.throws(() => dscpDial(64, async () => 0), /must be 1 to 63/);
});

test("dscpDial opens a WebSocket over the marked TCP fd and exchanges text and binary frames", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const addr = wss.address();
  assert.ok(addr && typeof addr === "object");
  const seenCalls: Array<{ host: string; port: number; dscp: number }> = [];
  const received: Array<string | Uint8Array> = [];
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      if (isBinary) ws.send(data, { binary: true });
      else ws.send(`echo:${data.toString("utf8")}`);
    });
  });
  try {
    const mesh = loadMesh();
    assert.equal(typeof mesh.dialTcpDscp, "function", "native mesh addon must export dialTcpDscp");
    const dial = dscpDial(43, async (host, port, dscp, timeoutMs) => {
      seenCalls.push({ host, port, dscp });
      return await mesh.dialTcpDscp!(host, port, dscp, timeoutMs);
    });
    let opened = false;
    let closedCount = 0;
    const done = new Promise<void>((resolve, reject) => {
      const sock = dial(`ws://127.0.0.1:${addr.port}/v1/hub/ws`, {
        open: () => {
          opened = true;
          sock.send("hello-hub");
          sock.send(new Uint8Array([1, 2, 3, 4]));
        },
        message: (frame) => {
          received.push(frame);
          if (received.length === 2) {
            sock.close(1000, "done");
            resolve();
          }
        },
        close: () => {
          closedCount++;
          if (received.length < 2) reject(new Error("closed early"));
        },
      });
    });
    await done;
    assert.equal(opened, true);
    assert.equal(closedCount, 1);
    assert.deepEqual(seenCalls, [{ host: "127.0.0.1", port: addr.port, dscp: 43 }]);
    assert.equal(received[0], "echo:hello-hub");
    assert.deepEqual(received[1], new Uint8Array([1, 2, 3, 4]));
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test("dscpDial closes a late-resolved fd if the HubSocket was cancelled mid-dial", async () => {
  let resolveDial!: (fd: number) => void;
  let closed = false;
  const dial = dscpDial(43, () => new Promise<number>((resolve) => { resolveDial = resolve; }));
  const sock = dial("ws://127.0.0.1:1/v1/hub/ws", {
    open: () => { throw new Error("must not open"); },
    message: () => { throw new Error("must not receive"); },
    close: () => { closed = true; },
  });
  sock.close(1000, "cancelled");
  assert.equal(closed, true);
  // Resolving with an invalid fd after cancel must not throw uncaught exceptions.
  resolveDial(-1);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("dscpDial upgrades wss:// over a marked TCP fd with TLS verification", async () => {
  const mesh = loadMesh();
  assert.equal(typeof mesh.dialTcpDscp, "function", "native mesh addon must export dialTcpDscp");
  const now = Date.now();
  const ca = makeCa(now, "hub test ca");
  const leaf = makeLeaf(ca, "hub test ca", "hub.example.test", now);
  const server = https.createServer({
    key: leaf.key.export({ format: "pem", type: "pkcs8" }),
    cert: pem(leaf.cert),
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      if (isBinary) ws.send(data, { binary: true });
      else ws.send(`tls:${data.toString("utf8")}`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    const dial = dscpDial(
      43,
      async (host, port, dscp, timeoutMs) => {
        assert.equal(host, "hub.example.test");
        return await mesh.dialTcpDscp!("127.0.0.1", port, dscp, timeoutMs);
      },
      { ca: pem(ca.cert) },
    );
    const received: Array<string | Uint8Array> = [];
    await new Promise<void>((resolve, reject) => {
      const sock = dial(`wss://hub.example.test:${addr.port}/v1/hub/ws`, {
        open: () => {
          sock.send("secure");
          sock.send(new Uint8Array([9, 8, 7]));
        },
        message: (frame) => {
          received.push(frame);
          if (received.length === 2) {
            sock.close(1000, "done");
            resolve();
          }
        },
        close: () => {
          if (received.length < 2) reject(new Error("wss closed early"));
        },
      });
    });
    assert.equal(received[0], "tls:secure");
    assert.deepEqual(received[1], new Uint8Array([9, 8, 7]));

    // Without trusting the test CA, TLS verification must reject the connection.
    const untrustedDial = dscpDial(43, async (_host, port, dscp, timeoutMs) =>
      mesh.dialTcpDscp!("127.0.0.1", port, dscp, timeoutMs),
    );
    const rejected = await new Promise<boolean>((resolve) => {
      untrustedDial(`wss://hub.example.test:${addr.port}/v1/hub/ws`, {
        open: () => resolve(false),
        message: () => {},
        close: () => resolve(true),
      });
    });
    assert.equal(rejected, true, "untrusted certificate must fail TLS handshake");
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("dscpDial times out when TCP connects but TLS handshake stalls", async () => {
  const mesh = loadMesh();
  assert.equal(typeof mesh.dialTcpDscp, "function");
  const held: net.Socket[] = [];
  const server = net.createServer((s) => { held.push(s); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    const dial = dscpDial(
      43,
      async (_host, port, dscp, timeoutMs) => mesh.dialTcpDscp!("127.0.0.1", port, dscp, timeoutMs),
      { timeoutMs: 150 },
    );
    const closed = await new Promise<boolean>((resolve) => {
      dial(`wss://hub.example.test:${addr.port}/v1/hub/ws`, {
        open: () => resolve(false),
        message: () => {},
        close: () => resolve(true),
      });
    });
    assert.equal(closed, true, "stalled TLS handshake must close so HubClient can reconnect");
  } finally {
    for (const s of held) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
