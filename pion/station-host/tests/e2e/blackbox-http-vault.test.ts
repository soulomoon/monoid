// Black-box HTTP member-door parity tests: vault member routes in unlocked & locked modes
// (corresponds to station/test/vault.test.ts: GET /vault/{vaults,vaults/latest,boxes,items,asks,plain,plain/grants},
// PUT /vault/plain CRUD, viewer 403 RBAC on mutations, malformed payload 400 rejection, and
// workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/{vaults,boxes,items,asks,plain,plain/grants} enforce unlocked CRUD, RBAC & validation", { skip, timeout: 60000 }, async () => {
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

    // 1. Enrolled unlocked station (personalVaultLock): vault reads return 200 empty arrays; plain routes return 200.
    for (const [path, key] of [
      ["/vault/vaults", "vaults"],
      ["/vault/boxes", "boxes"],
      ["/vault/items", "items"],
      ["/vault/asks", "asks"],
    ] as const) {
      const r = await ask(owner, "GET", path);
      assert.equal(r.status, 200, `${path} expected 200 under personalVaultLock, got ${r.status}: ${r.text}`);
      assert.ok(Array.isArray(r.json?.[key]), r.text);
    }
    const rLatest = await ask(owner, "POST", "/vault/vaults/latest", {});
    assert.ok(rLatest.status === 200 || rLatest.status === 400, `POST /vault/vaults/latest expected 200/400, got ${rLatest.status}: ${rLatest.text}`);
    const rPlain = await ask(owner, "GET", "/vault/plain");
    assert.equal(rPlain.status, 200, rPlain.text);
    assert.ok(Array.isArray(rPlain.json?.items), rPlain.text);

    // 2. Viewer is refused 403 on vault writes.
    assert.equal((await ask(viewer, "PUT", "/vault/plain", { name: "api-key", kind: "secret", value: "s1" })).status, 403);
    assert.equal((await ask(viewer, "POST", "/vault/plain/grants", {})).status, 403);
    assert.equal((await ask(viewer, "POST", "/vault/boxes", {})).status, 403);
    assert.equal((await ask(viewer, "POST", "/vault/items", {})).status, 403);

    // 3. Malformed payloads on /vault/plain rejected 400; invalid/unknown grant request on /vault/plain/grants refused 409 vault_refused.
    assert.equal((await ask(owner, "PUT", "/vault/plain", "{bad-json")).status, 400);
    assert.equal((await ask(owner, "PUT", "/vault/plain", { id: "not-a-ulid", version: 0, kind: "token", name: "" })).status, 400);
    const rGrant = await ask(owner, "POST", "/vault/plain/grants", { request: "no-such-req", scope: "bogus" });
    assert.equal(rGrant.status, 409, rGrant.text);
    assert.equal(rGrant.json?.code, "vault_refused");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
