// Black-box HTTP member-door parity tests: Windows screen service route & overview projection
// (corresponds to station/test/screen-service.test.ts: PUT /screen-service enforces manager RBAC,
// validates payload, and on non-Windows hosts cleanly refuses with 404 while GET /overview omits
// screenService) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: PUT /screen-service & GET /overview screenService enforce platform gating, RBAC & validation", { skip, timeout: 60000 }, async () => {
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

    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);

    // Viewer is always refused 403 at the member door before route dispatch.
    assert.equal((await ask(viewer, "PUT", "/screen-service", { on: true })).status, 403);

    if (process.platform !== "win32") {
      // On non-Windows hosts, screenService is absent from overview and PUT /screen-service returns 404.
      assert.equal(ov.json?.screenService, undefined);
      const rOwner = await ask(owner, "PUT", "/screen-service", { on: true });
      assert.equal(rOwner.status, 404, rOwner.text);
      const rMember = await ask(member, "PUT", "/screen-service", { on: true });
      assert.equal(rMember.status, 404, rMember.text);
      // (no route here to read a body: a malformed one is the same 404, never a 400 or a 500)
      assert.equal((await ask(owner, "PUT", "/screen-service", "{")).status, 404);
      assert.equal((await ask(owner, "PUT", "/screen-service", { on: "yes" })).status, 404);
      // and nothing about it in the overview after asking either
      assert.equal((await ask(owner, "GET", "/overview")).json?.screenService, undefined);
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
