// Black-box HTTP member-door parity tests (Batch 10): machine-sessions discovery & import routes
// (corresponds to station/test/machine-sessions.test.ts: GET /machine-sessions,
// GET /machine-sessions/:runtime/:id, POST /machine-sessions validation, path-traversal rejection,
// RBAC & workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /machine-sessions list, detail & import enforce RBAC, traversal rejection & validation", { skip, timeout: 60000 }, async () => {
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

  const fakeHome = fresh("ms-home");
  const env = { PATH: binOf("a-reply"), HOME: fakeHome, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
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

    // 1. GET /machine-sessions succeeds for home owner & viewer (empty under isolated HOME).
    const list1 = await ask(homeOwner, "GET", "/machine-sessions");
    assert.equal(list1.status, 200, list1.text);
    assert.ok(Array.isArray(list1.json?.sessions), list1.text);
    assert.equal((await ask(homeViewer, "GET", "/machine-sessions")).status, 200);

    // 2. GET /machine-sessions/:runtime/:id rejects unknown runtime/id & traversal.
    const badRt = await ask(homeOwner, "GET", "/machine-sessions/unknown-rt/id1");
    assert.ok(badRt.status === 400 || badRt.status === 404, badRt.text);
    const missing = await ask(homeOwner, "GET", "/machine-sessions/claude/no-such-session");
    assert.equal(missing.status, 404, missing.text);
    const trav = await ask(homeOwner, "GET", "/machine-sessions/codex/..%2F..%2Fetc%2Fpasswd");
    assert.ok(trav.status === 400 || trav.status === 404, trav.text);

    // 3. POST /machine-sessions: viewer 403, bad JSON / missing fields -> 400, unknown id -> 404.
    assert.equal((await ask(homeViewer, "POST", "/machine-sessions", { runtime: "claude", id: "x" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/machine-sessions", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/machine-sessions", {})).status, 400);
    const impMissing = await ask(homeOwner, "POST", "/machine-sessions", { runtime: "claude", id: "no-such-id" });
    assert.ok(impMissing.status === 404 || impMissing.status === 400, impMissing.text);

    // 4. Joined workspace access: GET /machine-sessions stays scoped/authorized cleanly.
    const listW2 = await ask(joinedOwner, "GET", "/machine-sessions");
    assert.ok(listW2.status === 200 || listW2.status === 403, listW2.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
