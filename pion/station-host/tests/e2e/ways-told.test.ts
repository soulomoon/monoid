// A workspace's ways told where they are kept apart from its stations (mesh/ways.ts, cloud/presence.ts): two hosts of
// one workspace on loopback iroh, a member's device changing them on one. Each station tells still.fail's cloud the
// record it keeps on its presence socket (`waysTeller`: `ways.put`, once a socket, again on the next), and the other
// station, brought level, tells its members' devices on their event streams (`tellWays`: `event: ways`). Under
// scripts/native.ts run (mesh runner), as overview-workspaces.test.ts.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, closers, fresh, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

const R1 = "https://r1.relay.invalid";
const R2 = "https://r2.relay.invalid";
const OWN = "https://own.relay.invalid";

/// The control plane of the test's: each station's presence socket given its state, and every frame it said kept with
/// the station that said it.
async function plane(stateOf: (station: string) => object) {
  const sockets = new Map<WebSocket, string>();
  const heard: { station: string; frame: any }[] = [];
  const server = httpServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  });
  const wss = new WebSocketServer({ noServer: true });
  const send = (ws: WebSocket, station: string) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [R1, R2], stillfail_relays: [R1, R2], revocations: [], ...stateOf(station) }));
  };
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("error", () => sockets.delete(ws));
      ws.on("message", (m) => {
        const text = String(m);
        if (text === "ping") return void ws.send("pong");
        try { heard.push({ station, frame: JSON.parse(text) }); } catch {}
      });
      send(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const s of sockets.keys()) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const push = () => { for (const [ws, st] of sockets) send(ws, st); };
  /// The socket of `station` cut by the plane (as a deploy of it cuts them all).
  const cut = (station: string) => { for (const [ws, st] of sockets) if (st === station) ws.terminate(); };
  const socketsOf = (station: string) => [...sockets.values()].filter((s) => s === station).length;
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, heard, push, cut, socketsOf };
}

/// A member's event stream, kept reading: what it was told so far.
async function events(conn: Connection) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const got = { text: "" };
  void (async () => {
    for (;;) {
      const chunk = await reader.chunk().catch(() => null);
      if (chunk === null) return;
      got.text += chunk.toString("utf8");
    }
  })();
  return got;
}

const waysEvents = (text: string) => [...text.matchAll(/event: ways\ndata: ([^\n]*)\n/g)].map((m) => JSON.parse(m[1]!));

test("a workspace's ways told to still.fail's cloud by each station keeping them, once a socket, and to the other station's devices as it is brought level", { skip, timeout: 60_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: R1, relay_urls: [R1, R2], stillfail_relays: [R1, R2], revocations: [], ...placeOf(s.id) }));
  }
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}\nheard ${JSON.stringify(p.heard)}`;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) {
      await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
      await given("its peer's address", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    }
    const toA = await openAdminConn(device, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", device.id()));
    const toB = await openAdminConn(device, b.id, `127.0.0.1:${pb}`, signMemberJwt("w1", device.id()));
    assert.ok(toA.helloReply.ok && toB.helloReply.ok, JSON.stringify([toA.helloReply, toB.helloReply]));
    const onB = await events(toB.conn);
    const putsOf = (station: string) => p.heard.filter((h) => h.station === station && h.frame?.type === "ways.put").map((h) => h.frame);
    assert.deepEqual([putsOf(a.id), putsOf(b.id)], [[], []], "no record kept, none told");

    // A relay of the workspace's own, added on A by a member's device.
    const set = await adminCall(toA.conn, "POST", "/ways", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ relays: [OWN] })));
    assert.equal(set.status, 200, set.body);
    const rec = JSON.parse(set.body);
    const told = { type: "ways.put", workspace: "w1", relays: [OWN], off: [], at: rec.at, station: a.id };
    assert.deepEqual(await given("A tells the cloud", () => putsOf(a.id)[0], detail), told);
    // B brought level tells the cloud the same record, and its members' devices that the ways changed.
    assert.deepEqual(await given("B tells the cloud", () => putsOf(b.id)[0], detail), told);
    assert.deepEqual(await given("B's devices told", () => waysEvents(onB.text)[0], () => `${onB.text.slice(-800)}\n${detail()}`), { workspace: "w1" });

    // still.fail's first relay turned off: told once more by each, the devices told again.
    const off = await adminCall(toA.conn, "POST", "/ways", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ way: R1, on: false })));
    assert.equal(off.status, 200, off.body);
    const rec2 = JSON.parse(off.body);
    assert.deepEqual(rec2.off, [R1]);
    await given("both tell the change", () => putsOf(a.id).length === 2 && putsOf(b.id).length === 2, detail);
    assert.deepEqual(putsOf(a.id)[1], { ...told, off: [R1], at: rec2.at });
    await given("B's devices told again", () => waysEvents(onB.text).length === 2, () => onB.text.slice(-800));
    // The way it is gone by on B, as A changed it.
    const viewB = await adminCall(toB.conn, "GET", "/ways");
    assert.deepEqual([JSON.parse(viewB.body).off, JSON.parse(viewB.body).at], [[R1], rec2.at]);

    // A's socket cut: the record told again on the next, once.
    p.cut(a.id);
    await given("A told again on its next socket", () => putsOf(a.id).length === 3, detail, 30_000);
    assert.deepEqual(putsOf(a.id)[2], putsOf(a.id)[1]);
  } finally {
    await device.close();
    await sa.stop();
    await sb.stop();
  }
});
