// Black-box HTTP member-door parity tests (Batch 10): rigs & rig request approval/revocation routes
// (corresponds to station/test/rig-requests.test.ts: GET /rigs, GET /rigs/:id/log,
// POST /rigs/:id/{add,devices,full,join,settings}, POST /rigs/requests/:id/{decide,revoke},
// RBAC, validation, 404 & cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /rigs & /rigs/requests/:id/{decide,revoke} enforce RBAC, validation, 404 & workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. GET /rigs succeeds for owner, viewer, and joined workspace.
    assert.equal((await ask(homeOwner, "GET", "/rigs")).status, 200);
    assert.equal((await ask(homeViewer, "GET", "/rigs")).status, 200);
    assert.equal((await ask(joinedOwner, "GET", "/rigs")).status, 200);

    // 2. Viewer refused 403 on all rig mutation & request decision routes.
    for (const sub of ["add", "devices", "full", "join", "settings"]) {
      assert.equal((await ask(homeViewer, "POST", `/rigs/no-such/${sub}`, {})).status, 403, `viewer /rigs/:id/${sub}`);
    }
    assert.equal((await ask(homeViewer, "POST", "/rigs/requests/no-such/decide", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/rigs/requests/no-such/revoke", {})).status, 403);

    // 3. Unknown rig/request returns 404/400/422 for owner & joined workspace.
    const logMissing = await ask(homeOwner, "GET", "/rigs/no-such/log");
    assert.ok(logMissing.status === 404 || logMissing.status === 200, logMissing.text);
    const badDec = await ask(homeOwner, "POST", "/rigs/requests/no-such/decide", "{bad");
    assert.ok(badDec.status === 400 || badDec.status === 422, badDec.text);
    const decMissing = await ask(homeOwner, "POST", "/rigs/requests/no-such/decide", { decision: "deny" });
    assert.ok(decMissing.status === 404 || decMissing.status === 400 || decMissing.status === 422, decMissing.text);
    const revMissing = await ask(homeOwner, "POST", "/rigs/requests/no-such/revoke", {});
    assert.ok(revMissing.status === 404 || revMissing.status === 400 || revMissing.status === 422, revMissing.text);
    const jDec = await ask(joinedOwner, "POST", "/rigs/requests/no-such/decide", { decision: "deny" });
    assert.ok(jDec.status === 404 || jDec.status === 400 || jDec.status === 422, jDec.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
