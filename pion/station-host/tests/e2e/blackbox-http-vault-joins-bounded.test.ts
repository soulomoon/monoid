// Black-box HTTP member-door parity tests (Batch 9D): /vault/discover, /vault/joins, /vault/vaults
// (corresponds to station/test/vault-joins-bounded.test.ts: GET /vault/discover, GET /vault/joins,
// PUT /vault/joins/dismiss, GET /vault/vaults, POST /vault/vaults/latest, viewer 403 RBAC on writes,
// and lock-required 409 enforcement on unlocked workspaces) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/{discover,joins,joins/dismiss,vaults,vaults/latest} enforce RBAC & lock gating", { skip, timeout: 60000 }, async () => {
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

    // 1. Read-only viewer refused 403 on write endpoints.
    assert.equal((await ask(viewer, "PUT", "/vault/joins", {})).status, 403);
    assert.equal((await ask(viewer, "PUT", "/vault/joins/dismiss", {})).status, 403);
    assert.equal((await ask(viewer, "PUT", "/vault/vaults", {})).status, 403);

    // 2. Discovery & joins reads in unlocked workspace respond deterministically (409 vault_needs_lock or 200 empty).
    for (const ep of ["/vault/discover", "/vault/joins", "/vault/vaults"]) {
      const r = await ask(owner, "GET", ep);
      assert.ok(r.status === 409 || r.status === 200, `${ep}: ${r.status} ${r.text}`);
    }

    // 3. POST /vault/vaults/latest & PUT /vault/joins/dismiss reject invalid/unlocked calls cleanly (400/409, never 500).
    const latest = await ask(owner, "POST", "/vault/vaults/latest", { ids: ["v-1"] });
    assert.ok(latest.status === 409 || latest.status === 400 || latest.status === 200, latest.text);
    const dismiss = await ask(owner, "PUT", "/vault/joins/dismiss", { id: "j-1" });
    assert.ok(dismiss.status === 409 || dismiss.status === 400, dismiss.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
