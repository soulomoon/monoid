// Black-box HTTP member-door parity tests (Batch 10): replica retirement routes (switched off)
// (corresponds to station/test/replica-retire.test.ts: GET /retire/preview, POST /retire refused,
// DELETE /retire, POST /retire/again, RBAC & cross-workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /retire{,/preview,/again} enforce disabled-retirement refusal, RBAC & workspace scoping", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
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

    // 1. Viewer & non-manager member refused 403 on retire mutations.
    assert.equal((await ask(homeViewer, "POST", "/retire", {})).status, 403);
    assert.equal((await ask(homeMember, "POST", "/retire", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/retire")).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/retire/again", {})).status, 403);

    // 2. Owner GET /retire/preview works (200); POST /retire refused (400/403/409/410/503); DELETE & /again report nothing retiring.
    const prev = await ask(homeOwner, "GET", "/retire/preview");
    assert.equal(prev.status, 200, prev.text);
    const startRetire = await ask(homeOwner, "POST", "/retire", {});
    assert.ok(startRetire.status >= 400 && startRetire.status < 500, startRetire.text);
    const delRetire = await ask(homeOwner, "DELETE", "/retire");
    assert.ok(delRetire.status === 200 || delRetire.status === 404 || delRetire.status === 409, delRetire.text);
    const againRetire = await ask(homeOwner, "POST", "/retire/again", {});
    assert.ok(againRetire.status === 400 || againRetire.status === 404 || againRetire.status === 409, againRetire.text);

    // 3. Joined workspace owner also refused on POST /retire.
    const joinedRetire = await ask(joinedOwner, "POST", "/retire", {});
    assert.ok(joinedRetire.status >= 400 && joinedRetire.status < 500, joinedRetire.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
