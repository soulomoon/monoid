// Black-box HTTP member-door parity tests (Batch 4D): compress.test.ts (zstd response
// compression negotiation over stillfail/admin/1: >=512B JSON compressed with content-encoding:zstd
// and no content-length, gzip-only or absent accept-encoding uncompressed, <512B small JSON
// uncompressed, incompressible image/png media uncompressed, and live SSE GET /events zstd
// streaming) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createZstdDecompress, zstdDecompressSync } from "node:zlib";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: compress (zstd whole JSON negotiation, threshold, media bypass, and SSE stream)", { skip, timeout: 60000 }, async () => {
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
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);

    // Strip live host-sampled fields (disk.freeBytes changes under concurrent test disk I/O; apiProviders probes asynchronously).
    const stableOverview = (ov: any) => {
      const { disk: _disk, apiProviders: _apiProviders, ...rest } = ov;
      return rest;
    };

    // 1. Large JSON response (GET /overview, well over 512 bytes):
    const plain = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers["content-encoding"], undefined, "uncompressed when not asked");
    assert.ok(plain.body.length >= 512, `overview should be >=512 bytes, got ${plain.body.length}`);
    const expectedJson = JSON.parse(plain.body.toString("utf8"));
    assert.equal(typeof expectedJson.disk?.freeBytes, "number");

    // gzip-only is NOT compressed (station only negotiates zstd).
    const gzipOnly = await adminRaw(owner.conn, "GET", "/overview", { "accept-encoding": "gzip", "stillfail-lang": "en" });
    assert.equal(gzipOnly.status, 200);
    assert.equal(gzipOnly.headers["content-encoding"], undefined, "gzip-only stays uncompressed");
    const gzipJson = JSON.parse(gzipOnly.body.toString("utf8"));
    assert.equal(typeof gzipJson.disk?.freeBytes, "number");
    assert.deepEqual(stableOverview(gzipJson), stableOverview(expectedJson));

    // accept-encoding: gzip, zstd -> compressed with zstd, no content-length, smaller than plain.
    const zipped = await adminRaw(owner.conn, "GET", "/overview", { "accept-encoding": "gzip, zstd", "stillfail-lang": "en" });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers["content-encoding"], "zstd", `expected zstd, headers=${JSON.stringify(zipped.headers)}`);
    assert.equal(zipped.headers["content-length"], undefined, "compressed answer omits content-length");
    assert.ok(zipped.body.length < plain.body.length, `zstd ${zipped.body.length} should be < raw ${plain.body.length}`);
    const unpacked = JSON.parse(zstdDecompressSync(zipped.body).toString("utf8"));
    assert.equal(typeof unpacked.disk?.freeBytes, "number");
    assert.deepEqual(stableOverview(unpacked), stableOverview(expectedJson), "zstd-decompressed overview matches plain JSON");
    assert.ok(Array.isArray(unpacked.profiles) && unpacked.profiles.length === 1);

    // 2. Small JSON response (<512 bytes, e.g. 404 or small error) stays uncompressed even with accept-encoding: zstd.
    const small = await adminRaw(owner.conn, "GET", "/sessions/nonexistent-key-xyz", { "accept-encoding": "zstd" });
    assert.equal(small.status, 404);
    assert.ok(small.body.length < 512);
    assert.equal(small.headers["content-encoding"], undefined, "small JSON stays uncompressed");

    // 3. Incompressible media (image/png > 1 KiB) stays uncompressed even with accept-encoding: zstd.
    const created = await adminRaw(owner.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
    assert.equal(created.status, 200, created.body.toString());
    const key = JSON.parse(created.body.toString()).key as string;
    const info = await adminRaw(owner.conn, "GET", `/sessions/${encodeURIComponent(key)}`);
    const wsDir = (JSON.parse(info.body.toString()).session ?? JSON.parse(info.body.toString())).workspace as string;
    mkdirSync(join(wsDir, "uploads"), { recursive: true });
    // Minimal PNG header + 4 KiB payload so it exceeds 512 bytes.
    const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4096, 0x42)]);
    writeFileSync(join(wsDir, "uploads/sample.png"), pngBytes);
    const pic = await adminRaw(owner.conn, "GET", `/sessions/${encodeURIComponent(key)}/files?name=sample.png`, { "accept-encoding": "zstd" });
    assert.equal(pic.status, 200, pic.body.toString());
    assert.equal(pic.headers["content-type"], "image/png");
    assert.equal(pic.headers["content-encoding"], undefined, "image/png is never zstd-compressed");
    assert.deepEqual(pic.body, pngBytes);

    // 4. SSE event stream (GET /events) with accept-encoding: zstd streams valid zstd chunks live.
    const evStream = await owner.conn.openBi();
    await writeLine(evStream, { method: "GET", path: "/admin/api/events", headers: { "accept-encoding": "gzip, zstd", "stillfail-lang": "en" } });
    await evStream.finish();
    const evReader = new LineReader(evStream);
    const evHead = await evReader.line();
    assert.equal(evHead.status, 200, JSON.stringify(evHead));
    assert.equal(evHead.headers?.["content-encoding"], "zstd", JSON.stringify(evHead));
    const dec = createZstdDecompress();
    let sseText = "";
    dec.on("data", (part: Buffer) => { sseText += part.toString("utf8"); });
    // Read first chunk(s) until we see the complete initial SSE `event: made` frame.
    for (let i = 0; i < 8 && !sseText.includes("\n\n"); i++) {
      const chunk = await evReader.chunk();
      if (chunk === null) break;
      await new Promise<void>((resolve, reject) => dec.write(chunk, (err) => (err ? reject(err) : resolve())));
    }
    assert.ok(sseText.includes("event: made\n"), `expected event: made in zstd SSE stream, got: ${sseText.slice(0, 200)}`);
    const dataLine = sseText.split("\n").find((l) => l.startsWith("data: "));
    assert.ok(dataLine, `expected data: line in zstd SSE stream, got: ${sseText.slice(0, 200)}`);
    const madePayload = JSON.parse(dataLine.slice("data: ".length));
    assert.equal(madePayload.rows, true);
    assert.equal(madePayload.marks, true);
    assert.equal(madePayload.shared, true);
    dec.close();
    await evStream.reset(0);
  } finally {
    await ep.close();
    await station.stop();
  }
});
