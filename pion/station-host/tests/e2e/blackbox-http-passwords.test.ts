// Black-box HTTP member-door parity tests (Batch 8B): /passwords/* fail-closed gate & RBAC routes
// (unlocked-station coverage: GET /passwords/requests initial empty shape for member & viewer,
// viewer 403 on POST /passwords/grants & POST /passwords/denials, unlocked station fail-closed
// 409 `password_needs_lock` on grants & denials, and unknown /passwords/nonexistent 404)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /passwords/{requests,grants,denials} enforces RBAC, lock gate 409, and 404 on unknown subpath", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers: [{ id: a.id, name: "a", ips: [] as string[] }],
    grant_keys: grantKeys,
    joined: [],
  };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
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

    // 1. GET /passwords/requests returns { requests: [], history: [] } for both owner and viewer.
    for (const [label, conn] of [["owner", owner], ["viewer", viewer]] as const) {
      const r = await ask(conn, "GET", "/passwords/requests");
      assert.equal(r.status, 200, `${label}: ${r.text}`);
      assert.deepEqual(r.json?.requests, []);
      assert.deepEqual(r.json?.history, []);
    }

    // 2. Read-only viewer is refused 403 on POST /passwords/grants and POST /passwords/denials.
    assert.equal((await ask(viewer, "POST", "/passwords/grants", {})).status, 403);
    assert.equal((await ask(viewer, "POST", "/passwords/denials", {})).status, 403);

    // 3. On an unlocked station (no workspace or personal lock pinned), POST /passwords/grants and
    //    POST /passwords/denials fail closed with 409 `password_needs_lock`.
    const gNoLock = await ask(owner, "POST", "/passwords/grants", { requestId: "req-1" });
    assert.equal(gNoLock.status, 409, gNoLock.text);
    assert.equal(gNoLock.json?.code, "password_needs_lock", gNoLock.text);

    const dNoLock = await ask(owner, "POST", "/passwords/denials", { requestId: "req-1" });
    assert.equal(dNoLock.status, 409, dNoLock.text);
    assert.equal(dNoLock.json?.code, "password_needs_lock", dNoLock.text);

    // 4. Unknown /passwords/* subpath returns 404.
    const unknown = await ask(owner, "GET", "/passwords/nonexistent");
    assert.equal(unknown.status, 404, unknown.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
