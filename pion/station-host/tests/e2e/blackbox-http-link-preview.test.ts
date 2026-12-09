// Black-box HTTP member-door parity tests (Batch 7E): link-preview.test.ts
// (GET /link-preview missing/invalid URL 400, non-HTTP scheme refusal, private/loopback/IPv4-mapped-IPv6
// SSRF refusal verified with zero hits on a local listener, and read-only viewer access)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /link-preview validates URLs and blocks loopback, private, and IPv4-mapped IPv6 SSRF before dialing", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // Local sentinel HTTP server on 127.0.0.1: provides zero-dial proof for loopback and
  // IPv4-mapped-loopback URLs below (private/RFC1918/link-local addresses are verified for {kind:"none"}).
  let sentinelHits = 0;
  const sentinel = createServer((_req, res) => {
    sentinelHits++;
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Private</title>");
  });
  await new Promise<void>((resolve) => sentinel.listen(0, "127.0.0.1", resolve));
  const sentinelPort = (sentinel.address() as AddressInfo).port;

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
  ];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const preview = async (c: typeof owner, url?: string) => {
      const path = url === undefined ? "/link-preview" : `/link-preview?url=${encodeURIComponent(url)}`;
      const r = await adminRaw(c.conn, "GET", path, { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Missing or malformed URL -> 400 (both owner and read-only viewer reach the route, not 403).
    const missingOwner = await preview(owner);
    assert.equal(missingOwner.status, 400, missingOwner.text);
    const missingViewer = await preview(viewer);
    assert.equal(missingViewer.status, 400, missingViewer.text);

    const badScheme = await preview(owner, "file:///etc/passwd");
    assert.equal(badScheme.status, 400, badScheme.text);

    // 2. Private, loopback, and IPv4-mapped IPv6 addresses must be refused as { kind: "none" } without dialing sentinel.
    for (const blocked of [
      `http://127.0.0.1:${sentinelPort}/private`,
      `http://localhost:${sentinelPort}/private`,
      `http://[::ffff:127.0.0.1]:${sentinelPort}/private`,
      `http://[::ffff:7f00:1]:${sentinelPort}/private`,
      `http://[0:0:0:0:0:FFFF:7F00:0001]:${sentinelPort}/private`,
      "http://[::1]/private",
      "http://[::ffff:192.168.1.1]/private",
      "http://10.1.2.3/private",
      "http://169.254.169.254/latest/meta-data/",
    ]) {
      const r = await preview(owner, blocked);
      assert.equal(r.status, 200, `expected 200 {kind:"none"} for ${blocked}, got ${r.status}: ${r.text}`);
      assert.deepEqual(r.json, { kind: "none" }, `expected {kind:"none"} for ${blocked}, got ${r.text}`);
    }
    assert.equal(sentinelHits, 0, "SSRF guard must block loopback/mapped IPv4 addresses before opening any TCP connection");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    sentinel.close();
    sentinel.closeAllConnections();
    await station.stop();
  }
});
