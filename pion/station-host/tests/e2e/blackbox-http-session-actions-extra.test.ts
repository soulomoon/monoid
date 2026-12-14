// Black-box HTTP member-door parity tests (Batch 10): extra session action & interrupted routes
// (corresponds to station/test/cold-hub.test.ts: POST /sessions/:key/{compact,reassign,
// retry,settings,warm}, POST /sessions/{dismiss-interrupted,resume-interrupted}, RBAC, validation & 404)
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

test("blackbox HTTP: /sessions/:key/{compact,reassign,retry,settings,warm} & interrupted routes enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Actions Extra" });
    assert.equal(s.status, 200, s.text);
    const key = s.json.key as string;
    const ek = encodeURIComponent(key);

    // 1. Viewer refused 403 on all session action & interrupted routes.
    for (const act of ["compact", "reassign", "retry", "settings", "warm"]) {
      assert.equal((await ask(homeViewer, "POST", `/sessions/${ek}/${act}`, {})).status, 403, `viewer ${act}`);
    }
    assert.equal((await ask(homeViewer, "POST", "/sessions/dismiss-interrupted", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/sessions/resume-interrupted", {})).status, 403);
    // (those a restart cut off, all of them: a read-only member reads them as the overview's own, never takes one up)
    const seen = await ask(homeViewer, "GET", "/interrupted");
    assert.equal(seen.status, 200, seen.text);
    assert.deepEqual(seen.json, { count: 0, items: [] });
    assert.equal((await ask(homeViewer, "POST", "/sessions/resume-interrupted", { keys: [key] })).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/sessions/dismiss-interrupted", { keys: [key] })).status, 403);
    assert.deepEqual((await ask(joinedOwner, "GET", "/interrupted")).json, { count: 0, items: [] });

    // 2. Cross-workspace isolation: w2 owner gets 404 on w1 session actions.
    for (const act of ["compact", "reassign", "retry", "settings", "warm"]) {
      assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/${act}`, {})).status, 404, `w2 ${act}`);
    }

    // 3. Owner calls on w1 session: settings update succeeds, invalid profile -> 400, compact/retry/reassign on idle session -> 400/409.
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/settings`, { profile: "nonexistent" })).status, 400);
    const setOk = await ask(homeOwner, "POST", `/sessions/${ek}/settings`, { model: "claude-opus-5-5" });
    assert.equal(setOk.status, 200, setOk.text);

    const cmp = await ask(homeOwner, "POST", `/sessions/${ek}/compact`, {});
    assert.ok(cmp.status === 400 || cmp.status === 409, cmp.text);
    const rty = await ask(homeOwner, "POST", `/sessions/${ek}/retry`, {});
    assert.ok(rty.status === 400 || rty.status === 409, rty.text);
    const rsn = await ask(homeOwner, "POST", `/sessions/${ek}/reassign`, {});
    assert.ok(rsn.status === 400 || rsn.status === 409, rsn.text);

    // 4. Interrupted bulk routes succeed cleanly when nothing is interrupted.
    assert.equal((await ask(homeOwner, "POST", "/sessions/dismiss-interrupted", {})).status, 200);
    assert.equal((await ask(homeOwner, "POST", "/sessions/resume-interrupted", {})).status, 200);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
