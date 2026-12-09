// Black-box HTTP member-door parity tests (Batch 8C): /xshare routes
// (PUT /xshare/hosts & PUT /sessions/:key/xshare: viewer 403 RBAC, non-starter member 403 vs
// owner/starter 200, invalid host/workspace/self-workspace 400 validation, unknown session 404,
// share -> add workspace -> revoke (`to: []`) lifecycle, and restart persistence readback via
// `GET /threads/:id` (`chat_shares`) + `xshare/state.json` revocation cleanup)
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

const GUEST_STATION_A = "a".repeat(64);
const GUEST_STATION_B = "b".repeat(64);

test("blackbox HTTP: PUT /xshare/hosts & PUT /sessions/:key/xshare enforce RBAC, validation, lifecycle & restart persistence", { skip, timeout: 60000 }, async () => {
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
    joined: [],
  };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const otherMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-ivy", email: "ivy@example.com" }));
    assert.ok(owner.helloReply.ok && otherMember.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

    // Create a session owned by owner@example.com and discover its thread id.
    const sess = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "XShare Target" });
    assert.equal(sess.status, 200, sess.text);
    const key = sess.json.key as string;
    const encKey = encodeURIComponent(key);
    const threadsBefore = await ask(owner, "GET", "/threads");
    assert.equal(threadsBefore.status, 200, threadsBefore.text);
    const threadId = threadsBefore.json?.[0]?.id as number;
    assert.ok(typeof threadId === "number" && threadId > 0, threadsBefore.text);

    // 1. Viewer is refused 403 on both /xshare/hosts and /sessions/:key/xshare.
    assert.equal((await ask(viewer, "PUT", "/xshare/hosts", { workspace: "w-ext", name: "Ext", station: GUEST_STATION_A, stationName: "ext-1" })).status, 403);
    assert.equal((await ask(viewer, "PUT", `/sessions/${encKey}/xshare`, { to: [] })).status, 403);

    // 2. Non-starter member (bob@example.com) is refused 403 when trying to share owner's chat.
    const bobShare = await ask(otherMember, "PUT", `/sessions/${encKey}/xshare`, {
      to: [{ workspace: "w-ext-1", name: "Partner", stations: [{ id: GUEST_STATION_A, name: "partner-1" }] }],
      write: false,
    });
    assert.equal(bobShare.status, 403, bobShare.text);

    // 3. Validation errors -> 400 (self-workspace or empty station on /xshare/hosts, sharing to own workspace w1, missing `to`) & unknown session -> 404.
    assert.equal((await ask(owner, "PUT", "/xshare/hosts", { workspace: "w1", name: "Self", station: GUEST_STATION_A, stationName: "bad" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/xshare/hosts", { workspace: "w-ext", name: "Ext", station: "", stationName: "bad" })).status, 400);
    assert.equal((await ask(owner, "PUT", `/sessions/${encKey}/xshare`, { to: [{ workspace: "w1", name: "Self", stations: [{ id: GUEST_STATION_A, name: "g" }] }] })).status, 400);
    assert.equal((await ask(owner, "PUT", `/sessions/${encKey}/xshare`, {})).status, 400);
    assert.equal((await ask(owner, "PUT", `/sessions/${encodeURIComponent("chat:c-doesnotexist")}/xshare`, {
      to: [{ workspace: "w-ext-1", name: "Partner", stations: [{ id: GUEST_STATION_A, name: "p1" }] }],
    })).status, 404);

    // 4. Positive: PUT /xshare/hosts trusts an external host station.
    const trustOk = await ask(owner, "PUT", "/xshare/hosts", {
      workspace: "w-ext-host",
      name: "External Host WS",
      station: GUEST_STATION_A,
      stationName: "ext-host-1",
    });
    assert.equal(trustOk.status, 200, trustOk.text);
    assert.equal(trustOk.json?.ok, true);

    // 5. Positive: owner shares chat with w-ext-1, then adds w-ext-2 via `add`.
    const shared1 = await ask(owner, "PUT", `/sessions/${encKey}/xshare`, {
      to: [{ workspace: "w-ext-1", name: "Partner One", stations: [{ id: GUEST_STATION_A, name: "p1" }] }],
      write: true,
    });
    assert.equal(shared1.status, 200, shared1.text);
    assert.ok(shared1.json?.xshare, shared1.text);
    assert.equal(shared1.json.xshare.write, true);

    const added2 = await ask(owner, "PUT", `/sessions/${encKey}/xshare`, {
      add: { workspace: "w-ext-2", name: "Partner Two", stations: [{ id: GUEST_STATION_B, name: "p2" }] },
    });
    assert.equal(added2.status, 200, added2.text);
    assert.ok(added2.text.includes("w-ext-1") && added2.text.includes("w-ext-2"), added2.text);

    // Verify state.json persisted on disk.
    const stateOnDisk = readJson(join(a.data, "xshare", "state.json"));
    assert.ok(stateOnDisk && stateOnDisk.hosted?.[key], `expected hosted[${key}] in xshare/state.json`);

    // 6. Restart station, verify restored xshare state through real HTTP GET /threads/:id
    //    before revoking, then revoke with `to: []` and verify both HTTP and state.json are cleared.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner2.helloReply.ok);

    const threadAfterRestart = await ask(owner2, "GET", `/threads/${threadId}`);
    assert.equal(threadAfterRestart.status, 200, threadAfterRestart.text);
    assert.ok(threadAfterRestart.json?.xshare, `expected restored xshare on GET /threads/${threadId}: ${threadAfterRestart.text}`);
    assert.equal(threadAfterRestart.json.xshare.write, true, threadAfterRestart.text);
    assert.ok(
      threadAfterRestart.text.includes("w-ext-1") && threadAfterRestart.text.includes("w-ext-2"),
      `restored xshare must include w-ext-1 and w-ext-2: ${threadAfterRestart.text}`,
    );

    const revoked = await ask(owner2, "PUT", `/sessions/${encKey}/xshare`, { to: [] });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.json?.xshare, null, revoked.text);

    const threadAfterRevoke = await ask(owner2, "GET", `/threads/${threadId}`);
    assert.equal(threadAfterRevoke.status, 200, threadAfterRevoke.text);
    assert.equal(threadAfterRevoke.json?.xshare, null, threadAfterRevoke.text);
    await given(
      "revoked xshare guests cleared from xshare/state.json",
      () => readJson(join(a.data, "xshare", "state.json"))?.hosted?.[key]?.guests === undefined,
      station.err,
    );
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
