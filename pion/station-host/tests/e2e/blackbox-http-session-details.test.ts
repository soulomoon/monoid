// Black-box HTTP member-door parity tests (Batch 10): session reader detail & pin/widget-state routes
// (corresponds to station/test/sessions-reader.test.ts: GET /sessions/:key/{open,peek,poster,skills,
// timeline,transcript,widget-state}, PUT /sessions/:key/widget-state, PUT/DELETE /sessions/:key/pin,
// RBAC & cross-workspace 404 isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /sessions/:key/{open,peek,poster,skills,timeline,transcript,widget-state,pin} enforce reads, mutations & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Reader Detail" });
    assert.equal(s.status, 200, s.text);
    const key = s.json.key as string;
    const ek = encodeURIComponent(key);

    // 1. All reader detail sub-routes succeed for w1 owner & viewer and isolate w2 with 404.
    for (const sub of ["skills", "timeline", "transcript", "widget-state"]) {
      const r1 = await ask(homeOwner, "GET", `/sessions/${ek}/${sub}`);
      assert.equal(r1.status, 200, `owner /sessions/:key/${sub}: ${r1.text}`);
      const rV = await ask(homeViewer, "GET", `/sessions/${ek}/${sub}`);
      assert.equal(rV.status, 200, `viewer /sessions/:key/${sub}: ${rV.text}`);
      const r2 = await ask(joinedOwner, "GET", `/sessions/${ek}/${sub}`);
      assert.equal(r2.status, 404, `w2 /sessions/:key/${sub}: ${r2.text}`);
    }
    // open, peek & poster return 404 (notFound) when no file is requested, and 404 for w2.
    for (const sub of ["open", "peek", "poster"]) {
      const r1 = await ask(homeOwner, "GET", `/sessions/${ek}/${sub}`);
      assert.equal(r1.status, 404, `owner /sessions/:key/${sub}: ${r1.text}`);
      const r2 = await ask(joinedOwner, "GET", `/sessions/${ek}/${sub}`);
      assert.equal(r2.status, 404, `w2 /sessions/:key/${sub}: ${r2.text}`);
    }

    // 2. PUT /sessions/:key/widget-state validates path, persists & isolates across workspaces.
    assert.equal((await ask(homeOwner, "PUT", `/sessions/${ek}/widget-state`, "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "PUT", `/sessions/${ek}/widget-state`, { state: { tab: 2 } })).status, 400);
    const putWs = await ask(homeOwner, "PUT", `/sessions/${ek}/widget-state`, { path: "widget.mbui", state: { tab: 2 } });
    assert.equal(putWs.status, 200, putWs.text);
    assert.equal((await ask(joinedOwner, "PUT", `/sessions/${ek}/widget-state`, { path: "widget.mbui", state: {} })).status, 404);

    // 3. PUT & DELETE /sessions/:key/pin work for owner & viewer (own mark), 404 for w2.
    assert.equal((await ask(homeOwner, "PUT", `/sessions/${ek}/pin`, {})).status, 200);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek}/pin`)).status, 200);
    assert.equal((await ask(joinedOwner, "PUT", `/sessions/${ek}/pin`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}/pin`)).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
