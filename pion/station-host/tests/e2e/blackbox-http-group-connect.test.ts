// Black-box HTTP member-door parity tests (Batch 10): group connects & hub connector transfer routes
// (corresponds to station/test/group-connect.test.ts: POST /group/connects and
// POST /connects/:id/hub/{prepare,finish,abort,import} RBAC, validation, 404 & workspace isolation)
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

test("blackbox HTTP: POST /group/connects & /connects/:id/hub/{prepare,finish,abort,import} enforce RBAC, validation & 404", { skip, timeout: 60000 }, async () => {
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

    // 1. POST /group/connects: viewer refused 403, malformed JSON / missing fields -> 400.
    assert.equal((await ask(homeViewer, "POST", "/group/connects", {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/group/connects", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/group/connects", {})).status, 400);

    // 2. Hub connector transfer routes: viewer & non-manager member refused 403; prepare/finish/abort return exact 503 when Hub is unavailable; import requires exported payload (400).
    for (const step of ["prepare", "finish", "abort"]) {
      assert.equal((await ask(homeViewer, "POST", `/connects/nope/hub/${step}`, {})).status, 403, `viewer hub/${step}`);
      assert.equal((await ask(homeMember, "POST", `/connects/nope/hub/${step}`, {})).status, 403, `member hub/${step}`);
      const rOwn = await ask(homeOwner, "POST", `/connects/nope/hub/${step}`, {});
      assert.equal(rOwn.status, 503, `owner hub/${step}: ${rOwn.text}`);
      assert.equal(rOwn.json?.error, "The workspace Hub is unavailable", `owner hub/${step}: ${rOwn.text}`);
      const rJoin = await ask(joinedOwner, "POST", `/connects/nope/hub/${step}`, {});
      assert.equal(rJoin.status, 503, `joined hub/${step}: ${rJoin.text}`);
      assert.equal(rJoin.json?.error, "The workspace Hub is unavailable", `joined hub/${step}: ${rJoin.text}`);
    }
    assert.equal((await ask(homeViewer, "POST", "/connects/nope/hub/import", {})).status, 403);
    assert.equal((await ask(homeMember, "POST", "/connects/nope/hub/import", {})).status, 403);
    const impOwn = await ask(homeOwner, "POST", "/connects/nope/hub/import", {});
    assert.equal(impOwn.status, 400, impOwn.text);
    assert.equal(impOwn.json?.error, "Export the stopped Hub connector before importing it", impOwn.text);
    const impJoin = await ask(joinedOwner, "POST", "/connects/nope/hub/import", {});
    assert.equal(impJoin.status, 400, impJoin.text);
    assert.equal(impJoin.json?.error, "Export the stopped Hub connector before importing it", impJoin.text);

    // 3. Cross-workspace connect isolation: connect created in w1 is visible in w1 overview and 404 to w2 on delete.
    const c1 = await ask(homeOwner, "PUT", "/connects/grp-w1", {
      kind: "comma",
      url: "https://comma.example.com",
      token: "tok-grp",
      bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
    });
    assert.equal(c1.status, 200, c1.text);
    assert.equal((await ask(joinedOwner, "DELETE", "/connects/grp-w1")).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/grp-w1")).status, 200);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
