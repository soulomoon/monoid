// Black-box HTTP member-door parity tests: profile configuration CRUD & validation
// (corresponds to station/test/accounts-config.test.ts: POST /profiles creates keyed &
// api-provider profiles, rejects invalid ids/unknown providers/missing keys with 400,
// PUT /profiles/:id updates name/models/enabled, DELETE /profiles/:id removes profile
// and persists config.json, and enforces manager-only RBAC) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /profiles CRUD enforces validation, access-kind runtimes, config.json persistence & manager RBAC", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. RBAC: read-only viewer cannot create or delete profiles (403).
    assert.equal((await ask(viewer, "POST", "/profiles", { id: "v1", name: "V1", access: { kind: "anthropic-api", key: "k" } })).status, 403);
    assert.equal((await ask(viewer, "DELETE", "/profiles/cc")).status, 403);

    // 2. Validation errors: bad id (uppercase), unknown provider, missing key for opencode-go, azure-openai without endpoint.
    assert.equal((await ask(owner, "POST", "/profiles", { id: "BAD_ID", name: "Bad", access: { kind: "anthropic-api", key: "k" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-nope", name: "Nope", access: { kind: "api-provider", provider: "nope", key: "k" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-empty", name: "Empty", access: { kind: "opencode-go" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-az", name: "Az", access: { kind: "api-provider", provider: "azure-openai", key: "k" } })).status, 400);

    // 3. Create custom api-provider profile pointing at local mock server -> succeeds, runs dsh/pi, persisted in config.json.
    const mockProvider = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-alpha" }] }));
    });
    await new Promise<void>((r) => mockProvider.listen(0, "127.0.0.1", r));
    const mockBase = `http://127.0.0.1:${(mockProvider.address() as AddressInfo).port}/v1`;
    try {
      const created = await ask(owner, "POST", "/profiles", {
        id: "ds-api",
        name: "Custom API",
        access: { kind: "api-provider", provider: "custom", key: "sk-custom-test", endpoint: mockBase, protocol: "chat_completions" },
        models: ["model-alpha"],
      });
      assert.equal(created.status, 200, created.text);
      const createdId = created.json?.id ?? "ds-api";
      const ov = await ask(owner, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      const dsView = ov.json.profiles.find((pr: any) => pr.id === createdId);
      assert.ok(dsView, `created profile missing from overview: ${ov.text}`);
      assert.ok(Array.isArray(dsView.runtimes) && dsView.runtimes.includes("dsh"), JSON.stringify(dsView));

      // 4. Update profile name and models via PUT /profiles/:id.
      const updated = await ask(owner, "PUT", `/profiles/${encodeURIComponent(createdId)}`, {
        name: "Custom API Updated",
        models: ["model-alpha", "model-beta"],
      });
      assert.equal(updated.status, 200, updated.text);
      const cfgAfterPut = readJson(join(a.data, "config.json"));
      const persisted = cfgAfterPut?.profiles?.find((pr: any) => pr.id === createdId);
      assert.equal(persisted?.name, "Custom API Updated");
      assert.deepEqual(persisted?.models, ["model-alpha", "model-beta"]);

      // 5. Delete profile via DELETE /profiles/:id -> removed from config.json; deleting again returns 404.
      const del = await ask(owner, "DELETE", `/profiles/${encodeURIComponent(createdId)}`);
      assert.equal(del.status, 200, del.text);
      assert.equal(readJson(join(a.data, "config.json"))?.profiles?.some((pr: any) => pr.id === createdId), false);
      assert.equal((await ask(owner, "DELETE", `/profiles/${encodeURIComponent(createdId)}`)).status, 404);
    } finally {
      mockProvider.closeAllConnections();
      await new Promise<void>((r) => mockProvider.close(() => r()));
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
