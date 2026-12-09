// Black-box HTTP member-door parity tests (Batch 10): thread relay routes
// (corresponds to station/test/relay.test.ts: GET /threads/:id/relay, GET /threads/:id/relay/people,
// POST /threads/:id/relay, RBAC, unknown thread/connect 404, validation & cross-workspace isolation)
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

test("blackbox HTTP: /threads/:id/relay & /threads/:id/relay/people enforce RBAC, 404, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Relay Thread" });
    assert.equal(s.status, 200, s.text);
    const tid = s.json.thread.id as number;

    // 1. GET /threads/:id/relay succeeds for w1 owner & viewer; unknown thread -> 404.
    const rList = await ask(homeOwner, "GET", `/threads/${tid}/relay`);
    assert.equal(rList.status, 200, rList.text);
    assert.equal((await ask(homeViewer, "GET", `/threads/${tid}/relay`)).status, 200);
    assert.equal((await ask(homeOwner, "GET", "/threads/999999/relay")).status, 404);

    // 2. GET /threads/:id/relay/people validates connect param; unknown thread -> 404.
    const rPeople = await ask(homeOwner, "GET", `/threads/${tid}/relay/people?connect=no-such`);
    assert.ok(rPeople.status === 404 || rPeople.status === 400, rPeople.text);
    assert.equal((await ask(homeOwner, "GET", "/threads/999999/relay/people?connect=x")).status, 404);

    // 3. POST /threads/:id/relay: viewer 403, bad JSON / missing fields -> 400, unknown thread -> 404.
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/relay`, {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/relay`, "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/relay`, {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/threads/999999/relay", { connect: "c1", target: "t1" })).status, 404);

    // 4. Cross-workspace isolation: w2 owner gets 404 on w1 thread relay routes.
    assert.equal((await ask(joinedOwner, "GET", `/threads/${tid}/relay`)).status, 404);
    assert.equal((await ask(joinedOwner, "GET", `/threads/${tid}/relay/people?connect=c1`)).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/relay`, { connect: "c1", target: "t1" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
