// Black-box HTTP member-door parity tests (Batch 4G): policy-decisions-scope.test.ts &
// overview-decisions-dedup.test.ts (PUT /automatic-decisions/policy validation & RBAC,
// GET /overview automaticDecisions workspace isolation including deleted-session home-workspace
// inclusion, member/viewer policy hiding, concurrent manager requests, and cache invalidation on
// policy change) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: automatic-decisions policy validation, workspace scoping (including deleted sessions on home), and concurrent overview isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-owner", email: "owner@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-admin", email: "admin@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-mem", email: "mem@example.com" }));
    const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-view", email: "view@example.com" }));
    const joinedAdmin = await openAdminConn(eps[4]!, a.id, at, signMemberJwt("w2", eps[4]!.id(), "admin", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joinedAdmin.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. PUT /automatic-decisions/policy RBAC & validation.
    const validPolicy = {
      policy: "Archive finished chats",
      options: [
        { id: "landed", name: "Landed", rubric: "PR merged", archive: true },
        { id: "answered", name: "Answered", rubric: "Still active", archive: false },
      ],
    };
    assert.equal((await ask(member, "PUT", "/automatic-decisions/policy", validPolicy)).status, 403);
    assert.equal((await ask(viewer, "PUT", "/automatic-decisions/policy", validPolicy)).status, 403);
    assert.equal((await ask(owner, "PUT", "/automatic-decisions/policy", { policy: "", options: validPolicy.options })).status, 400);
    assert.equal((await ask(owner, "PUT", "/automatic-decisions/policy", { policy: "x", options: [validPolicy.options[0]] })).status, 400);
    assert.equal((await ask(owner, "PUT", "/automatic-decisions/policy", {
      policy: "x",
      options: [
        { id: "a", name: "A", rubric: "r", archive: false },
        { id: "b", name: "B", rubric: "r", archive: false },
      ],
    })).status, 400, "requires at least one archive option");

    const setW1 = await ask(owner, "PUT", "/automatic-decisions/policy", validPolicy);
    assert.equal(setW1.status, 200, setW1.text);
    const setW2 = await ask(joinedAdmin, "PUT", "/automatic-decisions/policy", validPolicy);
    assert.equal(setW2.status, 200, setW2.text);

    // 2. Seed decision_checks across w1, null (legacy home), deleted-session (home), and w2 (joined).
    const now = Date.now();
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const insSess = db.prepare("INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES(?,?,?,?,?,?,?,?,?,?)");
      const insChk = db.prepare("INSERT INTO decision_checks(session, created_at, result) VALUES(?,?,?)");
      insSess.run("s-w1-a", "chat", "chat:a", "claude", "cc", "/w/a", "t1", now, now, "w1");
      insSess.run("s-w1-null", "chat", "chat:n", "claude", "cc", "/w/n", "t2", now, now, null);
      insSess.run("s-w2-a", "chat", "chat:2a", "claude", "cc", "/w/2a", "t3", now, now, "w2");
      insSess.run("s-w2-b", "chat", "chat:2b", "claude", "cc", "/w/2b", "t4", now, now, "w2");
      insChk.run("s-w1-a", now - 1000, JSON.stringify({ result: { selected: "landed" }, option: { id: "landed", name: "Landed" } }));
      insChk.run("s-w1-null", now - 900, JSON.stringify({ result: { selected: "answered" }, option: { id: "answered", name: "Answered" } }));
      insChk.run("deleted-session", now - 800, JSON.stringify({ result: { selected: "answered" }, option: { id: "answered", name: "Answered" } }));
      insChk.run("s-w2-a", now - 700, JSON.stringify({ result: { selected: "landed" }, option: { id: "landed", name: "Landed" } }));
      insChk.run("s-w2-b", now - 600, JSON.stringify({ result: { selected: "answered" }, option: { id: "answered", name: "Answered" } }));
    } finally {
      db.close();
    }

    // 3. Concurrent GET /overview across managers, members, viewers, and joined workspace.
    const [ovOwner, ovAdmin, ovMember, ovViewer, ovW2] = await Promise.all([
      ask(owner, "GET", "/overview"),
      ask(admin, "GET", "/overview"),
      ask(member, "GET", "/overview"),
      ask(viewer, "GET", "/overview"),
      ask(joinedAdmin, "GET", "/overview"),
    ]);
    for (const r of [ovOwner, ovAdmin, ovMember, ovViewer, ovW2]) assert.equal(r.status, 200, r.text);

    // Home managers see w1 + null + deleted-session = 3 checked.
    assert.equal(ovOwner.json.automaticDecisions?.canEdit, true);
    assert.equal(ovOwner.json.automaticDecisions?.canEditPolicy, true);
    assert.equal(ovOwner.json.automaticDecisions?.policy?.checked, 3, `home owner checked: ${JSON.stringify(ovOwner.json.automaticDecisions?.policy)}`);
    assert.equal(ovAdmin.json.automaticDecisions?.policy?.checked, 3, `home admin checked: ${JSON.stringify(ovAdmin.json.automaticDecisions?.policy)}`);

    // Joined admin sees ONLY w2's 2 sessions (never w1, null, or deleted-session).
    assert.equal(ovW2.json.automaticDecisions?.policy?.checked, 2, `joined admin checked: ${JSON.stringify(ovW2.json.automaticDecisions?.policy)}`);

    // Members and viewers never receive policy or canEditPolicy.
    for (const r of [ovMember, ovViewer]) {
      assert.equal(r.json.automaticDecisions?.canEdit, false);
      assert.equal(r.json.automaticDecisions?.policy, undefined);
      assert.equal(r.json.automaticDecisions?.canEditPolicy, undefined);
    }

    // 4. Updating policy immediately reflects in subsequent GET /overview.
    const updatedPolicy = {
      policy: "Updated archive rule",
      options: [
        { id: "done", name: "Done", rubric: "Completed", archive: true },
        { id: "open", name: "Open", rubric: "Ongoing", archive: false },
      ],
    };
    assert.equal((await ask(owner, "PUT", "/automatic-decisions/policy", updatedPolicy)).status, 200);
    const ovAfter = await ask(admin, "GET", "/overview");
    assert.equal(ovAfter.status, 200);
    assert.equal(ovAfter.json.automaticDecisions?.policy?.text, "Updated archive rule");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
