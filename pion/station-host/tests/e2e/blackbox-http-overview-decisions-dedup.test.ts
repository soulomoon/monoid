// Black-box HTTP member-door parity tests (Batch 9B): concurrent overview & role/workspace separation
// (corresponds to station/test/overview-decisions-dedup.test.ts: concurrent GET /overview requests
// across owner/member/viewer and home/joined workspaces return properly role- & workspace-scoped
// views without cross-contamination, and reflect immediate invalidation after settings mutations)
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

test("blackbox HTTP: concurrent GET /overview isolates roles & workspaces and invalidates on decision/settings change", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1Owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o1", email: "o1@example.com" }));
    const w1Member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-o2", email: "o2@example.com" }));
    const w1Viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2Admin = await openAdminConn(eps[4]!, a.id, at, signMemberJwt("w2", eps[4]!.id(), "admin", { sub: "u-a2", email: "a2@example.com" }));
    assert.ok(w1Owner.helloReply.ok && w1Member.helloReply.ok && w2Owner.helloReply.ok && w1Viewer.helloReply.ok && w2Admin.helloReply.ok);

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

    // Create a session in w1 only, so chat counts differ between w1 and w2.
    assert.equal((await ask(w1Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Dedup Chat" })).status, 200);

    // 1. Burst concurrent GET /overview across home owner, home member, and joined owner.
    const [ovO1a, ovO1b, ovM1, ovO2] = await Promise.all([
      ask(w1Owner, "GET", "/overview"),
      ask(w1Owner, "GET", "/overview"),
      ask(w1Member, "GET", "/overview"),
      ask(w2Owner, "GET", "/overview"),
    ]);
    assert.equal(ovO1a.status, 200, ovO1a.text);
    assert.equal(ovO1b.status, 200, ovO1b.text);
    assert.equal(ovM1.status, 200, ovM1.text);
    assert.equal(ovO2.status, 200, ovO2.text);
    assert.equal(ovO1a.json?.mesh?.workspaceId, "w1");
    assert.equal(ovO2.json?.mesh?.workspaceId, "w2");
    assert.equal(ovO1a.json?.automaticDecisions?.canEdit, true);
    assert.equal(ovM1.json?.automaticDecisions?.canEdit, false);
    assert.equal(ovO1a.json?.counts?.sessions, 1);
    assert.equal(ovO1b.json?.counts?.sessions, 1);
    assert.equal(ovO2.json?.counts?.sessions, 0);

    // 2. Mutating automatic-decisions invalidates overview immediately for subsequent reads.
    const put = await ask(w1Owner, "PUT", "/automatic-decisions", { completion: { enabled: false, model: null } });
    assert.equal(put.status, 200, put.text);
    const ovAfter = await ask(w1Owner, "GET", "/overview");
    assert.equal(ovAfter.status, 200, ovAfter.text);
    assert.equal(ovAfter.json?.automaticDecisions?.settings?.completion?.enabled, false);

    // 3. Policy update invalidates cached policy checks; burst of 6 concurrent manager/member/w2 requests stays consistent & isolated.
    const putPol = await ask(w1Owner, "PUT", "/automatic-decisions/policy", {
      policy: "Dedup coalescing rule",
      options: [
        { id: "keep", name: "Keep", rubric: "Active", archive: false },
        { id: "done", name: "Done", rubric: "Finished", archive: true },
      ],
    });
    assert.equal(putPol.status, 200, putPol.text);
    const burst = await Promise.all([
      ask(w1Owner, "GET", "/overview"),
      ask(w1Owner, "GET", "/overview"),
      ask(w1Owner, "GET", "/overview"),
      ask(w1Owner, "GET", "/overview"),
      ask(w1Member, "GET", "/overview"),
      ask(w2Owner, "GET", "/overview"),
    ]);
    for (let i = 0; i < 4; i++) {
      assert.equal(burst[i]!.status, 200, burst[i]!.text);
      assert.equal(burst[i]!.json?.automaticDecisions?.policy?.text, "Dedup coalescing rule");
      assert.equal(burst[i]!.json?.automaticDecisions?.canEdit, true);
    }
    assert.equal(burst[4]!.status, 200);
    assert.equal(burst[4]!.json?.automaticDecisions?.policy, undefined, "member must not receive policy");
    assert.equal(burst[4]!.json?.automaticDecisions?.canEdit, false);
    assert.equal(burst[5]!.status, 200);
    assert.notEqual(burst[5]!.json?.automaticDecisions?.policy?.text, "Dedup coalescing rule", "w2 must not receive w1 policy");

    // 4. Members are kept apart from managers, workspaces from each other, the home workspace from a joined one: asked
    //    at once, a member and a read-only one are given no policy and may edit nothing; a joined workspace's admin is
    //    given its own workspace's; a member asking after the managers' view was kept is still not given it.
    const [o, m, r, w2a] = await Promise.all([
      ask(w1Owner, "GET", "/overview"), ask(w1Member, "GET", "/overview"), ask(w1Viewer, "GET", "/overview"), ask(w2Admin, "GET", "/overview"),
    ]);
    assert.equal(o.json?.automaticDecisions?.policy?.text, "Dedup coalescing rule", o.text);
    for (const v of [m, r]) {
      assert.equal(v.status, 200, v.text);
      assert.equal(v.json?.automaticDecisions?.policy, undefined, "a member is not given the policy");
      assert.equal(v.json?.automaticDecisions?.canEditPolicy, undefined);
      assert.equal(v.json?.automaticDecisions?.canEdit, false);
    }
    assert.equal(w2a.json?.mesh?.workspaceId, "w2");
    assert.notEqual(w2a.json?.automaticDecisions?.policy?.text, "Dedup coalescing rule", "a joined workspace's admin reads its own policy");
    assert.equal(w2a.json?.automaticDecisions?.canEdit, true);
    const again = await ask(w1Member, "GET", "/overview");
    assert.equal(again.json?.automaticDecisions?.policy, undefined);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
