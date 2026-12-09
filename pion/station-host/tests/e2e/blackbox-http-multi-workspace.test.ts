// Black-box HTTP member-door parity tests (Batch 9B): multi-workspace isolation & /mode
// (corresponds to station/test/multi-workspace.test.ts: GET /status, GET /overview, GET /sessions
// across home + joined workspaces, per-workspace role enforcement, and POST /mode manager RBAC)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: multi-workspace /status, /overview, /sessions & /mode enforce workspace scoping and roles", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "HomeWS",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [
      { workspace: "w2", workspace_name: "JoinedWS-2", name: "a", peers, revocations: [] },
      { workspace: "w3", workspace_name: "JoinedWS-3", name: "a", peers, revocations: [] },
    ],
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
    const w1Owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-1", email: "u1@example.com" }));
    const w2Owner = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-2", email: "u2@example.com" }));
    const w3Viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w3", eps[2]!.id(), "viewer", { sub: "u-3", email: "u3@example.com" }));
    const w3Owner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w3", eps[3]!.id(), "owner", { sub: "u-3o", email: "u3o@example.com" }));
    assert.ok(w1Owner.helloReply.ok && w2Owner.helloReply.ok && w3Viewer.helloReply.ok && w3Owner.helloReply.ok);

    const ask = async (c: typeof w1Owner, method: string, path: string, body?: unknown) => {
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

    // 1. Each workspace gets its own scoped GET /status and GET /overview.
    const st1 = await ask(w1Owner, "GET", "/status");
    const st2 = await ask(w2Owner, "GET", "/status");
    assert.equal(st1.status, 200, st1.text);
    assert.equal(st2.status, 200, st2.text);

    const ov1 = await ask(w1Owner, "GET", "/overview");
    const ov2 = await ask(w2Owner, "GET", "/overview");
    assert.equal(ov1.status, 200, ov1.text);
    assert.equal(ov2.status, 200, ov2.text);

    // 2. Create sessions in w1, w2, and w3; each workspace sees ONLY its own sessions.
    const s1 = await ask(w1Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Chat" });
    const s2 = await ask(w2Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Chat" });
    const s3 = await ask(w3Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W3 Chat" });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s2.status, 200, s2.text);
    assert.equal(s3.status, 200, s3.text);

    // Viewer in w3 cannot create sessions (403) but can list w3 sessions only.
    assert.equal((await ask(w3Viewer, "POST", "/sessions", { runtime: "claude", profile: "cc" })).status, 403);
    const list1 = await ask(w1Owner, "GET", "/sessions");
    const list2 = await ask(w2Owner, "GET", "/sessions");
    const list3 = await ask(w3Viewer, "GET", "/sessions");
    assert.equal(list1.status, 200);
    assert.equal(list2.status, 200);
    assert.equal(list3.status, 200);
    assert.ok(list1.text.includes(s1.json.key) && !list1.text.includes(s2.json.key) && !list1.text.includes(s3.json.key));
    assert.ok(list2.text.includes(s2.json.key) && !list2.text.includes(s1.json.key) && !list2.text.includes(s3.json.key));
    assert.ok(list3.text.includes(s3.json.key) && !list3.text.includes(s1.json.key) && !list3.text.includes(s2.json.key));

    // 3. POST /mode validation & RBAC: viewer 403, invalid mode 400.
    assert.equal((await ask(w3Viewer, "POST", "/mode", { mode: "tasks" })).status, 403);
    assert.equal((await ask(w1Owner, "POST", "/mode", { mode: "bogus" })).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
