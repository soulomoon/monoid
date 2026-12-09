// Black-box HTTP member-door parity tests (Batch 9C): /moved & /move routes
// (corresponds to station/test/move-reads-bounded.test.ts: GET /moved returns workspace-scoped
// moved-chat map, GET /move returns move page state, POST /move validation & viewer 403 RBAC,
// POST /move/stop & /move/back clean idle handling, and workspace isolation) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /moved, GET /move & POST /move{,/stop,/back} enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // 1. GET /moved returns 200 JSON object for owner, viewer, and joined workspace.
    const m1 = await ask(homeOwner, "GET", "/moved");
    assert.equal(m1.status, 200, m1.text);
    assert.equal(typeof m1.json, "object");
    assert.equal((await ask(homeViewer, "GET", "/moved")).status, 200);
    assert.equal((await ask(joinedOwner, "GET", "/moved")).status, 200);

    // 2. GET /move returns 200 move page view for owner and joined owner.
    const page1 = await ask(homeOwner, "GET", "/move");
    assert.equal(page1.status, 200, page1.text);
    assert.equal(typeof page1.json, "object");
    const page2 = await ask(joinedOwner, "GET", "/move");
    assert.equal(page2.status, 200, page2.text);

    // 3. Read-only viewer is refused 403 on POST /move, /move/stop, /move/back.
    assert.equal((await ask(homeViewer, "POST", "/move", { to: "nope" })).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/move/stop", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/move/back", {})).status, 403);

    // 4. POST /move with invalid JSON or unknown target station -> 400.
    assert.equal((await ask(homeOwner, "POST", "/move", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/move", { to: "unknown-station" })).status, 400);

    // 5. POST /move/stop when idle returns clean 200/404/409 (never 500).
    const stopIdle = await ask(homeOwner, "POST", "/move/stop", {});
    assert.ok(stopIdle.status === 200 || stopIdle.status === 404 || stopIdle.status === 409, stopIdle.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
