// Black-box HTTP member-door parity tests (Batch 4E): host-info.test.ts (GET /host live and
// STILLFAIL_TEST_HOST=1 fictional sample), multi-workspace.test.ts (GET /workspaces and
// POST /workspaces/join RBAC across home & joined workspaces), and resources-watch.test.ts
// (POST /resources/processes/:pid/end RBAC & non-chat pid refusal) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation(extraEnv: Record<string, string> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "studio", ips: [] as string[] }];
  const membership = {
    workspace: "ws1", workspace_name: "Team", name: "studio", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Team w2", name: "studio", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "studio",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    ...extraEnv,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("ws1", eps[0]!.id(), "owner", { sub: "u-owner", email: "owner@example.com" }));
  const joinedAdmin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "admin", { sub: "u-jadmin", email: "jadmin@example.com" }));
  const joinedMember = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "member", { sub: "u-jmem", email: "jmem@example.com" }));
  const homeViewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("ws1", eps[3]!.id(), "viewer", { sub: "u-view", email: "view@example.com" }));
  assert.ok(homeOwner.helloReply.ok && joinedAdmin.helloReply.ok && joinedMember.helloReply.ok && homeViewer.helloReply.ok);

  const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, homeOwner, joinedAdmin, joinedMember, homeViewer, ask, close };
}

test("blackbox HTTP: GET /host live sample, GET /workspaces & POST /workspaces/join RBAC, and POST /resources/processes/:pid/end", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    // 1. Live GET /host: stationRssBytes === emberRssBytes > 0, disk.totalBytes > 0, cpuBusy null or [0, 1].
    const host = await s.ask(s.homeOwner, "GET", "/host");
    assert.equal(host.status, 200, host.text);
    assert.equal(typeof host.json.hostname, "string");
    assert.equal(typeof host.json.stationRssBytes, "number");
    assert.ok(host.json.stationRssBytes > 0, host.text);
    assert.equal(host.json.emberRssBytes, host.json.stationRssBytes, "both stationRssBytes and emberRssBytes match");
    assert.ok(host.json.disk?.totalBytes > 0, host.text);
    assert.ok(host.json.cpuBusy === null || (host.json.cpuBusy >= 0 && host.json.cpuBusy <= 1), host.text);

    // 2. GET /workspaces & POST /workspaces/join RBAC:
    const ownerWs = await s.ask(s.homeOwner, "GET", "/workspaces");
    assert.equal(ownerWs.status, 200, ownerWs.text);
    assert.equal(ownerWs.json.canJoin, true);
    assert.equal(ownerWs.json.workspaces.length, 2);
    assert.deepEqual(
      ownerWs.json.workspaces.map((w: any) => [w.workspace, w.home]),
      [["ws1", true], ["w2", false]],
    );

    const jAdminWs = await s.ask(s.joinedAdmin, "GET", "/workspaces");
    assert.equal(jAdminWs.status, 200, jAdminWs.text);
    assert.equal(jAdminWs.json.canJoin, true);
    assert.equal(jAdminWs.json.workspaces.length, 2);

    const jMemWs = await s.ask(s.joinedMember, "GET", "/workspaces");
    assert.equal(jMemWs.status, 200, jMemWs.text);
    assert.equal(jMemWs.json.canJoin, false);
    assert.deepEqual(jMemWs.json.workspaces.map((w: any) => [w.workspace, w.home]), [["w2", false]]);

    // Member cannot join a workspace (403); empty token rejected (400) for admin.
    assert.equal((await s.ask(s.joinedMember, "POST", "/workspaces/join", { token: "join-w3" })).status, 403);
    assert.equal((await s.ask(s.joinedAdmin, "POST", "/workspaces/join", { token: "" })).status, 400);

    // 3. POST /resources/processes/:pid/end: viewer 403, missing session 400, foreign session 404, unknown pid on own session 409.
    const created = await s.ask(s.homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const ownSession = created.json.key as string;
    assert.equal((await s.ask(s.homeViewer, "POST", "/resources/processes/999999/end", { session: ownSession })).status, 403);
    assert.equal((await s.ask(s.homeOwner, "POST", "/resources/processes/999999/end", {})).status, 400);
    assert.equal((await s.ask(s.joinedAdmin, "POST", "/resources/processes/999999/end", { session: ownSession })).status, 404);
    assert.equal((await s.ask(s.homeOwner, "POST", "/resources/processes/999999/end", { session: ownSession })).status, 409);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: GET /host under STILLFAIL_TEST_HOST=1 returns fictional isolated sample without leaking real host", { skip, timeout: 60000 }, async () => {
  const s = await bootStation({ STILLFAIL_TEST_HOST: "1" });
  try {
    const host = await s.ask(s.homeOwner, "GET", "/host");
    assert.equal(host.status, 200, host.text);
    assert.equal(host.json.hostname, "test-station");
    assert.equal(host.json.cpuModel, "Test CPU");
    assert.equal(host.json.disk?.path, "/test-station/data");
    assert.equal(host.json.cpuBusy, 0.25);
    assert.deepEqual(host.json.gpus, [{ name: "Test GPU", cores: 4, busy: 0.25 }]);
  } finally {
    await s.close();
  }
});
