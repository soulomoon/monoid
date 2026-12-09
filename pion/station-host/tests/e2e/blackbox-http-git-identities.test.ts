// Black-box HTTP member-door parity tests (Batch 8A): /git-identities routes
// (GET/PUT/DELETE /git-identities: initial empty state, member self-set & self-delete,
// member refused 403 when editing another member, owner editing another member 200,
// viewer 403 RBAC, invalid email/gitEmail 400 validation, joined-workspace isolation,
// and persistence across station restart) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /git-identities CRUD, self vs manager RBAC, validation, workspace isolation, and restart persistence", { skip, timeout: 60000 }, async () => {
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

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-ana", email: "ana@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-ivy", email: "ivy@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. Initial GET returns empty members list.
    const init = await ask(member, "GET", "/git-identities");
    assert.equal(init.status, 200, init.text);
    assert.deepEqual(init.json?.members, []);

    // 2. Viewer is refused 403 on PUT & DELETE.
    assert.equal((await ask(viewer, "PUT", "/git-identities", { gitName: "Ivy", gitEmail: "ivy@example.com" })).status, 403);
    assert.equal((await ask(viewer, "DELETE", "/git-identities")).status, 403);

    // 3. Member can set their own Git identity, but is refused 403 when trying to edit another member's.
    const selfSet = await ask(member, "PUT", "/git-identities", { gitName: "Ana Lin", gitEmail: "ana.lin@example.com" });
    assert.equal(selfSet.status, 200, selfSet.text);
    assert.equal(selfSet.json?.workspace, "w1");
    assert.equal(selfSet.json?.member?.gitName, "Ana Lin");
    assert.equal(selfSet.json?.member?.gitEmail, "ana.lin@example.com");

    const otherForbidden = await ask(member, "PUT", "/git-identities", {
      email: "owner@example.com",
      gitName: "Hijack",
      gitEmail: "hijack@example.com",
    });
    assert.equal(otherForbidden.status, 403, otherForbidden.text);
    const otherDelForbidden = await ask(member, "DELETE", "/git-identities?email=owner@example.com");
    assert.equal(otherDelForbidden.status, 403, otherDelForbidden.text);

    // 4. Owner can set another member's identity; invalid email/gitEmail returns 400.
    const ownerSetsBob = await ask(owner, "PUT", "/git-identities", {
      email: "bob@example.com",
      gitName: "Bob Chen",
      gitEmail: "bob@example.com",
    });
    assert.equal(ownerSetsBob.status, 200, ownerSetsBob.text);
    assert.equal(ownerSetsBob.json?.member?.gitName, "Bob Chen");

    const badEmail = await ask(owner, "PUT", "/git-identities", { email: "not-an-email", gitName: "X", gitEmail: "x@example.com" });
    assert.equal(badEmail.status, 400, badEmail.text);
    const badGitEmail = await ask(owner, "PUT", "/git-identities", { gitName: "X", gitEmail: "bad\nemail" });
    assert.equal(badGitEmail.status, 400, badGitEmail.text);

    // 5. Joined workspace (w2) is completely isolated from w1.
    const w2Before = await ask(joinedOwner, "GET", "/git-identities");
    assert.equal(w2Before.status, 200, w2Before.text);
    assert.deepEqual(w2Before.json?.members, [], `w2 must not see w1 identities: ${w2Before.text}`);
    const w2Set = await ask(joinedOwner, "PUT", "/git-identities", { gitName: "W2 Dev", gitEmail: "w2@example.com" });
    assert.equal(w2Set.status, 200, w2Set.text);
    assert.equal(w2Set.json?.workspace, "w2");

    // 6. Owner deletes bob@example.com; w1 still has ana@example.com.
    const delBob = await ask(owner, "DELETE", "/git-identities?email=bob@example.com");
    assert.equal(delBob.status, 200, delBob.text);
    const w1List = await ask(owner, "GET", "/git-identities");
    assert.equal(w1List.status, 200, w1List.text);
    assert.deepEqual(w1List.json.members.map((m: any) => m.email), ["ana@example.com"]);

    // 7. Restart station and verify both w1 and w2 identities persisted on disk.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bound(), await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-ana", email: "ana@example.com" }));
    const w2Owner2 = await openAdminConn(eps[1]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(member2.helloReply.ok && w2Owner2.helloReply.ok);

    const w1After = await ask(member2, "GET", "/git-identities");
    assert.equal(w1After.status, 200, w1After.text);
    assert.equal(w1After.json?.me?.gitName, "Ana Lin");
    assert.equal(w1After.json?.me?.gitEmail, "ana.lin@example.com");

    const w2After = await ask(w2Owner2, "GET", "/git-identities");
    assert.equal(w2After.status, 200, w2After.text);
    assert.deepEqual(w2After.json.members.map((m: any) => m.email), ["w2@example.com"]);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
