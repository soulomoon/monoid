// Black-box HTTP member-door parity tests (Batch 4F): projects-classification.test.ts &
// preset-projects.test.ts HTTP routes (GET/PUT /projects/info, PUT /threads/:id/classification,
// POST /projects/rename, POST /projects/merge, RBAC, validation, PROJECTS.jsonl persistence,
// and joined-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: projects info, thread classification, rename, merge, RBAC and workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-kai", email: "kai@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-ivy", email: "ivy@example.com" }));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-bob", email: "bob@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET/PUT /projects/info validation, RBAC, and persistence in PROJECTS.jsonl.
    const emptyInfo = await ask(member, "GET", "/projects/info");
    assert.equal(emptyInfo.status, 200, emptyInfo.text);
    assert.deepEqual(emptyInfo.json.projects, {});

    assert.equal((await ask(viewer, "PUT", "/projects/info", { name: "Alpha", note: "nope" })).status, 403);
    assert.equal((await ask(member, "PUT", "/projects/info", { note: "missing name" })).status, 400);
    assert.equal((await ask(member, "PUT", "/projects/info", { name: "Alpha", note: 123 })).status, 400);
    assert.equal((await ask(member, "PUT", "/projects/info", { name: "Alpha", refs: [123] })).status, 400);

    const putAlpha = await ask(member, "PUT", "/projects/info", { name: "Alpha", note: "Core infra", refs: ["https://example.com/alpha"] });
    assert.equal(putAlpha.status, 200, putAlpha.text);
    assert.equal(putAlpha.json.projects.Alpha?.note, "Core infra");
    assert.deepEqual(putAlpha.json.projects.Alpha?.refs, ["https://example.com/alpha"]);

    // Joined workspace w2 has its own isolated PROJECTS.jsonl and does NOT see w1's Alpha.
    const joinedInfo = await ask(joined, "GET", "/projects/info");
    assert.equal(joinedInfo.status, 200, joinedInfo.text);
    assert.equal(joinedInfo.json.projects.Alpha, undefined, "joined workspace cannot see home projects");

    // 2. PUT /threads/:id/classification (locks against agents, registers new project, sets tags).
    const s1 = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(s1.status, 200, s1.text);
    const tid1 = s1.json.thread.id as number;
    const s2 = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(s2.status, 200, s2.text);
    const tid2 = s2.json.thread.id as number;

    assert.equal((await ask(viewer, "PUT", `/threads/${tid1}/classification`, { project: "Alpha" })).status, 403);
    assert.equal((await ask(member, "PUT", "/threads/notanumber/classification", { project: "Alpha" })).status, 404);
    assert.equal((await ask(joined, "PUT", `/threads/${tid1}/classification`, { project: "Alpha" })).status, 404);

    const cls1 = await ask(member, "PUT", `/threads/${tid1}/classification`, { project: "Alpha", tags: ["backend", "p0"] });
    assert.equal(cls1.status, 200, cls1.text);
    const cls2 = await ask(member, "PUT", `/threads/${tid2}/classification`, { project: "Beta", tags: ["infra"] });
    assert.equal(cls2.status, 200, cls2.text);

    // Verify SQLite thread rows have project_locked = 1 and normalized tags.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const r1 = db.prepare("SELECT project, project_locked, tags FROM threads WHERE id = ?").get(tid1) as any;
      assert.equal(r1.project, "Alpha");
      assert.equal(r1.project_locked, 1);
      assert.deepEqual(JSON.parse(r1.tags), ["backend", "p0"]);
    } finally {
      db.close();
    }

    // Beta was auto-registered in PROJECTS.jsonl.
    const infoAfterCls = await ask(member, "GET", "/projects/info");
    assert.ok("Beta" in infoAfterCls.json.projects, infoAfterCls.text);
    const jsonl = readFileSync(join(a.data, "agent", "PROJECTS.jsonl"), "utf8");
    assert.ok(jsonl.includes("Alpha") && jsonl.includes("Beta"));

    // 3. POST /projects/rename (Alpha -> Gamma) and POST /projects/merge (Beta -> Gamma).
    assert.equal((await ask(viewer, "POST", "/projects/rename", { from: "Alpha", to: "Gamma" })).status, 403);
    const ren = await ask(member, "POST", "/projects/rename", { from: "Alpha", to: "Gamma" });
    assert.equal(ren.status, 200, ren.text);

    const mrg = await ask(member, "POST", "/projects/merge", { from: "Beta", to: "Gamma" });
    assert.equal(mrg.status, 200, mrg.text);

    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const p1 = (db2.prepare("SELECT project FROM threads WHERE id = ?").get(tid1) as any).project;
      const p2 = (db2.prepare("SELECT project FROM threads WHERE id = ?").get(tid2) as any).project;
      assert.equal(p1, "Gamma", "renamed thread project");
      assert.equal(p2, "Gamma", "merged thread project");
    } finally {
      db2.close();
    }

    // 4. Clearing classification (project: null, tags: null) and deleting project from PROJECTS.jsonl.
    const cleared = await ask(member, "PUT", `/threads/${tid1}/classification`, { project: null, tags: null });
    assert.equal(cleared.status, 200, cleared.text);
    const delProj = await ask(member, "PUT", "/projects/info", { name: "Gamma", delete: true });
    assert.equal(delProj.status, 200, delProj.text);
    assert.equal(delProj.json.projects.Gamma, undefined);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
