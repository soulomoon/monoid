// The workspaces' mesh directory between two hosts of one workspace on loopback iroh (mesh/scope-sync.ts): each
// configures its endpoint's scope and announces itself, the stations bring their announcements and a relay's record
// level (`meshScopes.exchange`, `meshRelays.exchange`), and an agent on the station that did not issue the relay
// revokes it with the `relays` tool through its issuer (`meshRelays.revoke`), every record checked by Node's own
// rules (relay-records.ts). Under scripts/native.ts run (mesh runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { relayRecordOf, signRelayRecord } from "../../../../station/src/mesh/relay-records.ts";
import { ENROLLMENT_ALPN, workspaceScope } from "../../../../station/src/mesh/enrollment-door.ts";
import { LineReader, makeGrantKeysAndSigner, writeLine } from "./member-door.ts";
import { closers, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

async function plane(stateOf: (station: string) => object) {
  const sockets = new Map<WebSocket, string>();
  const server = httpServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}")); });
  const wss = new WebSocketServer({ noServer: true });
  const send = (ws: WebSocket, station: string) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(station) })); };
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      send(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { for (const s of sockets.keys()) s.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, push: () => { for (const [ws, st] of sockets) send(ws, st); } };
}

const rows = (data: string, sql: string): any[] => {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  try { return db.prepare(sql).all() as any[]; } finally { db.close(); }
};

function tool(port: number, token: string, name: string, args: object): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const j = JSON.parse(Buffer.concat(chunks).toString());
        resolve({ text: (j.result?.content ?? []).map((c: any) => c.text ?? "").join("\n"), error: j.result?.isError === true });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  });
}

/// A station's own signature, by the key the program made in its data (`<data>/mesh/secret.key`, the Ed25519 seed).
const signerOf = (data: string) => {
  const seed = readFileSync(join(data, "mesh", "secret.key"));
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return (text: string) => sign(null, Buffer.from(text), key).toString("hex");
};

test("the mesh directory brought level between two hosts, a relay revoked through its issuer by the relays tool", { skip, timeout: 90_000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
  }
  const env = { PATH: process.env.PATH!, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const [sa, sb] = [await launch(a.data, a.app, env), await launch(b.data, b.app, env)];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  try {
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    const scope = workspaceScope(p.origin, "w1");
    // Each endpoint configured with the workspace's scope and its own announcement signed; each keeps the other's.
    for (const s of [a, b]) {
      await given("both announcements kept", () => rows(s.data, `SELECT node FROM mesh_announcements WHERE scope='${scope}'`).length === 2, detail, 30_000);
    }
    // A relay registered by A (as enrollment.ts `redeem` leaves it), its record signed by A's key as Node signs it.
    const relay = "c".repeat(64);
    const record = { scope, node: relay, issuer: a.id, generation: 1, name: "edge", made_by: "relay chat", revoked: 0 };
    const signed = signRelayRecord(record, signerOf(a.data));
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO mesh_relay_registrations(scope,node,issuer,generation,name,made_by,revoked) VALUES(?,?,?,1,'edge','relay chat',0)").run(scope, relay, a.id);
      db.prepare("INSERT INTO mesh_relay_records(scope,node,issuer,generation,body,signature) VALUES(?,?,?,1,?,?)").run(scope, relay, a.id, signed.body, signed.signature);
    } finally { db.close(); }
    p.push();
    await given("B takes A's relay record", () => rows(b.data, `SELECT body, signature FROM mesh_relay_records WHERE node='${relay}'`)[0], detail, 30_000);
    // An agent on B lists the workspace's relays (its own URLs and the registered mesh relays) and revokes R.
    const bdb = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
    try {
      bdb.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('relay-chat','chat','relay-chat','Relay chat','lin','claude','cc',?,'relay-token',1,1,'w1')").run(b.data);
    } finally { bdb.close(); }
    const listed = await tool(sb.door, "relay-token", "relays", { action: "list" });
    assert.equal(listed.error, false, listed.text);
    const list = JSON.parse(listed.text);
    assert.equal(list.workspace, "w1");
    assert.deepEqual(list.mesh.map((m: any) => [m.node, m.issuer, m.revoked]), [[relay, a.id, 0]], listed.text);
    const revoked = await tool(sb.door, "relay-token", "relays", { action: "revoke", node: relay });
    assert.equal(revoked.error, false, revoked.text + "\n" + detail());
    // A's revocation, checked by Node's rules as A's own signature.
    const reply = relayRecordOf(JSON.parse(revoked.text), scope, new Set([a.id]));
    assert.deepEqual([reply.node, reply.revoked, reply.generation], [relay, 1, 2]);
    assert.deepEqual(rows(a.data, `SELECT revoked, generation FROM mesh_relay_registrations WHERE node='${relay}'`).map((r) => [r.revoked, r.generation]), [[1, 2]]);
    const keptB = rows(b.data, `SELECT body, signature FROM mesh_relay_records WHERE node='${relay}'`)[0];
    assert.equal(relayRecordOf(keptB, scope, new Set([a.id])).revoked, 1);
    await given("A keeps its revocation", () => rows(a.data, `SELECT generation AS g FROM mesh_relay_records WHERE node='${relay}'`)[0]?.g === 2, detail);
    // An unreachable form refused, as Node's tool refuses it.
    const bad = await tool(sb.door, "relay-token", "relays", { action: "revoke", node: "nope" });
    assert.deepEqual([bad.error, bad.text], [true, "node must be a mesh relay public key from list"]);

    // Real `relays enroll` -> ENROLLMENT_ALPN one-use token redemption, replay rejection, and peer sync to B.
    const adb = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      adb.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('enroll-chat','chat','enroll-chat','Enroll chat','lin','claude','cc',?,'enroll-token',1,1,'w1')").run(a.data);
    } finally { adb.close(); }
    const enrolledTool = await tool(sa.door, "enroll-token", "relays", { action: "enroll", name: "edge-enroll" });
    assert.equal(enrolledTool.error, false, enrolledTool.text + "\n" + detail());
    const issued = JSON.parse(enrolledTool.text);
    assert.equal(issued.scope, scope);
    assert.equal(issued.issuer, a.id);
    assert.equal(typeof issued.token, "string");
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const relaySeed = randomBytes(32);
    const relayKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), relaySeed]), format: "der", type: "pkcs8" });
    const relaySign = (msg: Buffer) => sign(null, msg, relayKey);
    const relayEp = await addon.bind({ secretKey: relaySeed, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const dialEnroll = async (payload: object) => {
      const conn = await relayEp.connect({ id: a.id, ips: [`127.0.0.1:${pa}`] }, ENROLLMENT_ALPN);
      try {
        const stream = await conn.openBi();
        await writeLine(stream, payload);
        await stream.finish();
        const reply = await new LineReader(stream).line();
        return reply;
      } finally {
        conn.close(0, "done");
      }
    };
    const makeRelayAnnouncement = (revision: number, generation: number) => {
      const scopeBytes = Buffer.from(scope, "hex");
      const policyBytes = Buffer.alloc(32, 0);
      const endpointBytes = Buffer.from(relayEp.id(), "hex");
      const neighborBytes = Buffer.alloc(32, 0x55);
      const genBuf = Buffer.alloc(8);
      genBuf.writeBigUInt64BE(BigInt(generation));
      const bindingSig = relaySign(Buffer.concat([Buffer.from("mesh-neighbor-binding/v2\0"), scopeBytes, policyBytes, endpointBytes, neighborBytes, genBuf, Buffer.from([1])]));
      const descriptor = {
        binding: {
          scope: [...scopeBytes], policy: [...policyBytes], endpoint: [...endpointBytes], neighbor: [...neighborBytes],
          generation, transit: true, signature: [...bindingSig],
        },
        address: { id: neighborBytes.toString("hex"), addrs: [{ Ip: "127.0.0.1:4433" }] },
      };
      const body = JSON.stringify({ scope, node: relayEp.id(), revision, descriptor });
      const signature = relaySign(Buffer.concat([Buffer.from("mesh-announcement/v1\0"), Buffer.from(body)])).toString("hex");
      return { body, signature };
    };
    try {
      const first = await dialEnroll({ op: "enroll", scope, token: issued.token });
      assert.ok(first.ok, "first enroll succeeds: " + JSON.stringify(first) + "\n" + detail());
      const verified = relayRecordOf(first.ok, scope, new Set([a.id]));
      assert.deepEqual([verified.node, verified.issuer, verified.generation, verified.revoked], [relayEp.id(), a.id, 1, 0]);
      // Second redemption of the same one-use token MUST be rejected.
      const second = await dialEnroll({ op: "enroll", scope, token: issued.token });
      assert.equal(typeof second.error, "string", "second enroll must fail: " + JSON.stringify(second));
      assert.match(second.error, /already used|invalid/i);
      // Resume succeeds for the enrolled relay identity.
      const resumed = await dialEnroll({ op: "resume", scope });
      assert.ok(resumed.ok, "resume succeeds: " + JSON.stringify(resumed));
      // Station B receives the newly enrolled relay record through mesh directory sync.
      await given("B syncs enrolled relay", () => rows(b.data, `SELECT body, signature FROM mesh_relay_records WHERE node='${relayEp.id()}'`)[0], detail, 30_000);

      // P1-1: Real `op: "watch"` subscription receives initial atomic snapshot (`begin`/`record`/`end`) and closes on revocation.
      const watchConn = await relayEp.connect({ id: a.id, ips: [`127.0.0.1:${pa}`] }, ENROLLMENT_ALPN);
      try {
        const watchStream = await watchConn.openBi();
        const watchReader = new LineReader(watchStream);
        await writeLine(watchStream, { op: "watch", scope, announcement: makeRelayAnnouncement(1, 1) });
        const begin = await watchReader.line();
        assert.equal(begin.begin, 1, "watch initial begin frame: " + JSON.stringify(begin));
        assert.equal(begin.scope, scope);
        assert.equal(begin.generation, 1);
        assert.ok(Array.isArray(begin.nodes) && begin.nodes.includes(a.id) && begin.nodes.includes(b.id) && begin.nodes.includes(relayEp.id()), "nodes include stations and relay: " + JSON.stringify(begin.nodes));
        assert.equal(begin.generations?.[relayEp.id()], 1);
        assert.ok(typeof begin.count === "number" && begin.count >= 3, "snapshot includes stations and relay announcements: " + JSON.stringify(begin));
        const seenNodes = new Set<string>();
        for (let i = 0; i < begin.count; i++) {
          const recFrame = await watchReader.line();
          assert.ok(recFrame.record && typeof recFrame.record.body === "string" && typeof recFrame.record.signature === "string");
          seenNodes.add(JSON.parse(recFrame.record.body).node);
        }
        const end = await watchReader.line();
        assert.equal(end.end, 1, "watch initial end frame: " + JSON.stringify(end));
        assert.ok(seenNodes.has(a.id) && seenNodes.has(relayEp.id()), "snapshot records include station A and relay: " + JSON.stringify([...seenNodes]));

        // Revoking the relay through station B immediately terminates the active watch subscription on A.
        const closedPromise = watchConn.closed();
        const revWatch = await tool(sb.door, "relay-token", "relays", { action: "revoke", node: relayEp.id() });
        assert.equal(revWatch.error, false, revWatch.text + "\n" + detail());
        await Promise.race([
          closedPromise,
          new Promise((_, reject) => setTimeout(() => reject(new Error("watch connection did not close after revocation")), 10_000)),
        ]);
      } finally {
        watchConn.close(0, "watch test done");
      }
      // Subsequent `op: "watch"` after revocation MUST be rejected with relay_not_registered.
      const rejectedWatch = await dialEnroll({ op: "watch", scope, announcement: makeRelayAnnouncement(2, 1) });
      assert.equal(rejectedWatch.code, "relay_not_registered", "revoked relay watch must be rejected: " + JSON.stringify(rejectedWatch));
    } finally {
      await relayEp.close();
    }
  } finally {
    await sa.stop();
    await sb.stop();
  }
});
