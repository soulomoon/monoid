// Black-box HTTP member-door parity tests (Batch 9B): model catalog & overview projection
// (corresponds to station/test/model-catalog.test.ts: GET /overview exposes models & providers
// from catalog, ETag caching across restart, and revalidation when cloud advertises a new catalog)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: model catalog ETag fetch, overview models/providers projection & restart persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };

  let catalogHits = 0;
  let etag304Hits = 0;
  const catalogBody = JSON.stringify({
    version: 1,
    models: {
      "claude-opus-5-5": { maker: "anthropic", context: 200000, image: true, price: { input: 5, output: 25 } },
    },
  });

  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/v1/models" || path === "/releases/models.json" || path.includes("models")) {
        catalogHits++;
        if (req.headers["if-none-match"] === '"cat-v1"') {
          etag304Hits++;
          res.writeHead(304, { etag: '"cat-v1"' }).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json", etag: '"cat-v1"' }).end(catalogBody);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const ep = await bound();
  let station2: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    // 1. Wait for the station to fetch /v1/models and persist model-catalog.json with ETag "cat-v1".
    await given("catalog fetched", () => catalogHits >= 1, station.err);
    await given(
      "model-catalog.json persisted with etag",
      () => readJson(join(a.data, "model-catalog.json"))?.etag === '"cat-v1"',
      station.err,
    );
    const savedCat = readJson(join(a.data, "model-catalog.json"));
    assert.equal(savedCat?.etag, '"cat-v1"');
    assert.equal(savedCat?.models?.["claude-opus-5-5"]?.maker, "anthropic");

    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const r = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(r.status, 200);
    const ov = JSON.parse(r.body.toString("utf8"));
    assert.ok(Array.isArray(ov.profiles), "overview.profiles must be array");
    const cc = ov.profiles.find((p: any) => p.id === "cc");
    assert.ok(cc, "cc profile present in overview");
    assert.ok(Array.isArray(cc.models) && cc.models.includes("claude-opus-5-5"), `models missing claude-opus-5-5: ${JSON.stringify(cc)}`);
    assert.ok(Array.isArray(ov.apiProviders), "overview.apiProviders must be array");

    // 2. Restart the station on the same data directory: it must send If-None-Match: "cat-v1"
    //    and receive 304 Not Modified while preserving model-catalog.json.
    await station.stop();
    station2 = await launch(a.data, a.app, env);
    await given("station2 mesh listening", () => station2!.meshPort(), station2.err);
    await given("catalog 304 revalidated on restart", () => etag304Hits >= 1, station2.err);
    assert.ok(etag304Hits >= 1, `expected >= 1 304 hit on restart, got ${etag304Hits}`);
    assert.equal(readJson(join(a.data, "model-catalog.json"))?.etag, '"cat-v1"');
  } finally {
    await ep.close();
    if (station2) await station2.stop();
    else await station.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
