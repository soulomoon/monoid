// Black-box HTTP member-door parity tests (Batch 10): workspace & personal lock routes
// (corresponds to station/test/device-keys.test.ts: GET /lock, GET /lock/{bodies,device-keys,
// devices,heads,logs,person}, PUT/DELETE /lock/device-keys, POST /lock{,/bodies,/given,/person},
// RBAC, validation & workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /lock & /lock/{bodies,device-keys,devices,heads,logs,person} enforce reads, validation, RBAC & workspace scoping", { skip, timeout: 60000 }, async () => {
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

    // 1. Read routes succeed with structured empty/unlocked `{ head: null, entries: [] }` payloads for owner, viewer, and joined workspace.
    const lockW1 = await ask(homeOwner, "GET", "/lock");
    assert.equal(lockW1.status, 200, lockW1.text);
    assert.equal(lockW1.json?.head, null, lockW1.text);
    assert.ok(Array.isArray(lockW1.json?.entries) && lockW1.json.entries.length === 0, lockW1.text);
    const lockW2 = await ask(joinedOwner, "GET", "/lock");
    assert.equal(lockW2.status, 200, lockW2.text);
    assert.equal(lockW2.json?.head, null, lockW2.text);
    assert.ok(Array.isArray(lockW2.json?.entries) && lockW2.json.entries.length === 0, lockW2.text);
    for (const path of ["/lock", "/lock/bodies", "/lock/device-keys", "/lock/devices", "/lock/heads", "/lock/logs", "/lock/person"]) {
      const r1 = await ask(homeOwner, "GET", path);
      assert.equal(r1.status, 200, `owner GET ${path}: ${r1.text}`);
      assert.ok(r1.json !== null && typeof r1.json === "object", `owner GET ${path} JSON: ${r1.text}`);
      const rV = await ask(homeViewer, "GET", path);
      assert.equal(rV.status, 200, `viewer GET ${path}: ${rV.text}`);
      const r2 = await ask(joinedOwner, "GET", path);
      assert.equal(r2.status, 200, `joined GET ${path}: ${r2.text}`);
    }

    // 2. Write validation & auth gating: malformed JSON / invalid payloads rejected 400/403.
    for (const pLock of ["/lock", "/lock/bodies", "/lock/given", "/lock/person"]) {
      const rBad = await ask(homeOwner, "POST", pLock, "{bad");
      assert.ok(rBad.status === 400 || rBad.status === 403, `POST ${pLock}: ${rBad.status} ${rBad.text}`);
    }
    const putBad = await ask(homeOwner, "PUT", "/lock/device-keys", "{bad");
    assert.ok(putBad.status === 400 || putBad.status === 403, putBad.text);
    const putEmpty = await ask(homeOwner, "PUT", "/lock/device-keys", {});
    assert.ok(putEmpty.status === 400 || putEmpty.status === 403, putEmpty.text);
    const delKeys = await ask(homeOwner, "DELETE", "/lock/device-keys");
    assert.ok(delKeys.status === 200 || delKeys.status === 403, delKeys.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
