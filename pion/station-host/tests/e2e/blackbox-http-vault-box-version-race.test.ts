// Black-box HTTP member-door parity tests (Batch 9D): /vault/boxes & /vault/items routes
// (corresponds to station/test/vault-box-version-race.test.ts: GET/PUT /vault/boxes and
// GET/PUT /vault/items enforce viewer 403 RBAC on writes, lock-gate 409 in unlocked workspace,
// and reject malformed payloads cleanly) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/boxes & /vault/items enforce RBAC, lock gating & malformed payload rejection", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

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

    // 1. Viewer refused 403 on PUT /vault/boxes and PUT /vault/items.
    assert.equal((await ask(viewer, "PUT", "/vault/boxes", {})).status, 403);
    assert.equal((await ask(viewer, "PUT", "/vault/items", {})).status, 403);

    // 2. GET /vault/boxes returns 200 with personal-lock metadata; GET /vault/items?vault=v1 returns 404 vault_unknown.
    const boxes = await ask(owner, "GET", "/vault/boxes");
    assert.equal(boxes.status, 200, boxes.text);
    assert.ok(Array.isArray(boxes.json?.boxes), boxes.text);
    const items = await ask(owner, "GET", "/vault/items?vault=v1");
    assert.equal(items.status, 404, items.text);
    assert.equal(items.json?.code, "vault_unknown", items.text);

    // 3. PUT /vault/boxes rejects invalid cert (400/409); PUT /vault/items for unknown vault returns 404 vault_unknown.
    const putBox = await ask(owner, "PUT", "/vault/boxes", { cert: "invalid" });
    assert.ok(putBox.status === 400 || putBox.status === 409, putBox.text);
    const putItem = await ask(owner, "PUT", "/vault/items", { vault: "v1", id: "i1" });
    assert.equal(putItem.status, 404, putItem.text);
    assert.equal(putItem.json?.code, "vault_unknown", putItem.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
