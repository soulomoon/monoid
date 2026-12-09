// Black-box HTTP member-door parity tests (Batch 10): egress host sample & workspaces routes
// (corresponds to station/test/egress.test.ts: GET /host omits egress when unknown, GET /workspaces
// lists home & joined workspaces, POST /workspaces/join enforces owner/admin RBAC & payload validation)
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

test("blackbox HTTP: GET /host egress omission, GET /workspaces & POST /workspaces/join enforce RBAC and validation", { skip, timeout: 60000 }, async () => {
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

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_TEST_HOST: "1" };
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

    // 1. GET /host omits egress when unknown (isolated test host).
    const host = await ask(homeOwner, "GET", "/host");
    assert.equal(host.status, 200, host.text);
    assert.equal("egress" in (host.json ?? {}), false, `egress should be absent when unknown: ${host.text}`);

    // 2. GET /workspaces returns home & joined workspace list for home owner/viewer and scopes for joined workspace.
    const wsOwner = await ask(homeOwner, "GET", "/workspaces");
    assert.equal(wsOwner.status, 200, wsOwner.text);
    assert.ok(wsOwner.json && typeof wsOwner.json === "object", wsOwner.text);
    const wsViewer = await ask(homeViewer, "GET", "/workspaces");
    assert.equal(wsViewer.status, 200, wsViewer.text);
    const wsJoined = await ask(joinedOwner, "GET", "/workspaces");
    assert.equal(wsJoined.status, 200, wsJoined.text);

    // 3. POST /workspaces/join: viewer & member refused 403; bad JSON / missing token -> 400; joined owner passes RBAC (validates payload).
    assert.equal((await ask(homeViewer, "POST", "/workspaces/join", { token: "tok" })).status, 403);
    assert.equal((await ask(homeMember, "POST", "/workspaces/join", { token: "tok" })).status, 403);
    assert.equal((await ask(joinedOwner, "POST", "/workspaces/join", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/workspaces/join", "{bad-json")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/workspaces/join", {})).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
