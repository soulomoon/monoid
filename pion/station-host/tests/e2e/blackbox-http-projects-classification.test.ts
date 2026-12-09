// Black-box HTTP member-door parity tests (Batch 9C): projects classification & info routes
// (corresponds to station/test/projects-classification.test.ts: GET/PUT /projects/info
// validation + persistence, PUT /threads/:id/classification project_locked + >3 tags validation,
// POST /projects/rename & /projects/merge, viewer 403 RBAC even with cached Idempotency-Key,
// and cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /projects/{info,rename,merge} & /threads/:id/classification enforce RBAC, validation, idempotency & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
        ...extra,
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. PUT /projects/info validation + persistence + idempotency key isolation against viewer.
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { note: "missing name" })).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", refs: [123] })).status, 400);
    const idem = "idem-proj-info-1";
    const putOk = await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", note: "the language", refs: ["https://example.test/pion"] }, { "idempotency-key": idem });
    assert.equal(putOk.status, 200, putOk.text);

    // Read-only viewer is refused 403 EVEN with the exact cached Idempotency-Key!
    const viewerReplay = await ask(homeViewer, "PUT", "/projects/info", { name: "Pion", note: "hijack" }, { "idempotency-key": idem });
    assert.equal(viewerReplay.status, 403, viewerReplay.text);

    // GET /projects/info returns Pion for w1 (and viewer can read), isolated from w2.
    const infoW1 = await ask(homeViewer, "GET", "/projects/info");
    assert.equal(infoW1.status, 200, infoW1.text);
    assert.ok(infoW1.text.includes("Pion"), infoW1.text);
    const infoW2 = await ask(joinedOwner, "GET", "/projects/info");
    assert.equal(infoW2.status, 200, infoW2.text);
    assert.ok(!infoW2.text.includes("the language"), `w2 leaked w1 project info: ${infoW2.text}`);

    // 2. Create a chat in w1 and classify it via PUT /threads/:id/classification.
    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Classify Me" });
    assert.equal(s1.status, 200, s1.text);
    const tid = s1.json.thread.id as number;

    // >3 tags rejected 400; viewer rejected 403; w2 rejected 404.
    assert.equal((await ask(homeViewer, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["t1", "t2", "t3", "t4"] })).status, 400);
    assert.equal((await ask(joinedOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 404);

    const clsOk = await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["ui", "perf"] });
    assert.equal(clsOk.status, 200, clsOk.text);

    // 3. POST /projects/rename and POST /projects/merge: viewer 403, missing args 400, valid rename 200.
    assert.equal((await ask(homeViewer, "POST", "/projects/rename", { from: "Pion", to: "PionLang" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/projects/rename", { from: "", to: "PionLang" })).status, 400);
    const ren = await ask(homeOwner, "POST", "/projects/rename", { from: "Pion", to: "PionLang" });
    assert.equal(ren.status, 200, ren.text);

    const infoAfter = await ask(homeOwner, "GET", "/projects/info");
    assert.equal(infoAfter.status, 200, infoAfter.text);
    assert.ok(infoAfter.text.includes("PionLang"), infoAfter.text);

    // Unknown proposal resolve returns 404.
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/proposals/999/resolve`, { action: "dismiss" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: MCP chat_list project/offset/compact pagination, project_manage propose/reclassify/merge & thread/chats projection.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const peers2 = [{ id: a2.id, name: "a", ips: [] as string[] }];
    const membership2 = { workspace: "w1", workspace_name: "Home", name: "a", peers: peers2, grant_keys: gk2, joined: [] };
    const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

    const env2 = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
    const ep2 = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const station2 = await launch(a2.data, a2.app, env2);
    try {
      const port2 = await given("mesh listening", () => station2.meshPort(), station2.err);
      await given("online", () => readJson(join(a2.data, "run", "presence.json"))?.online === true, station2.err);
      const mcpInfo = await given("mcp.json written", () => readJson(join(a2.data, "run", "mcp.json")), station2.err);
      const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
      const owner = await openAdminConn(ep2, a2.id, `127.0.0.1:${port2}`, sign2("w1", ep2.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
      assert.ok(owner.helloReply.ok);
      const a = a2;

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    assert.equal((await ask("PUT", "/projects/info", { name: "monoid", note: "core" })).status, 200);
    assert.equal((await ask("PUT", "/projects/info", { name: "merge-dst", note: "dest" })).status, 200);
    const sCaller = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Caller Chat" });
    const sNull = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Null Unclassified" });
    const sEmpty = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Empty Unclassified" });
    const sNamed = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Named Monoid" });
    assert.equal(sCaller.status, 200);
    assert.equal(sNull.status, 200);
    assert.equal(sEmpty.status, 200);
    assert.equal(sNamed.status, 200);
    const tidNull = sNull.json.thread.id as number;
    const tidEmpty = sEmpty.json.thread.id as number;
    const tidNamed = sNamed.json.thread.id as number;
    const callerKey = sCaller.json.key as string;
    const thNull = await ask("GET", `/threads/${tidNull}`);
    assert.equal(thNull.status, 200, thNull.text);
    const nullAddr = `${thNull.json.channel}/${thNull.json.threadTs}`;

    assert.equal((await ask("PUT", `/threads/${tidEmpty}/classification`, { project: "" })).status, 200);
    assert.equal((await ask("PUT", `/threads/${tidNamed}/classification`, { project: "monoid", tags: ["bug"] })).status, 200);

    // Fetch caller session MCP token.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try {
      token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(callerKey) as { token: string }).token;
    } finally {
      db.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200, `${name} HTTP ${res.status}`);
      const json: any = await res.json();
      assert.ok(!json.error, `${name} JSON-RPC error: ${JSON.stringify(json)}`);
      return String(json.result?.content?.[0]?.text ?? "");
    };

    // 1. chat_list project="" unifies NULL and "", excludes "monoid", compact emits exact thread address.
    const unclass = await callMcp("chat_list", { project: "", compact: true, limit: 100 });
    assert.match(unclass, /Null Unclassified/);
    assert.match(unclass, /Empty Unclassified/);
    assert.doesNotMatch(unclass, /Named Monoid/);
    assert.ok(unclass.includes(nullAddr), `compact output must include thread address ${nullAddr}: ${unclass}`);

    // 2. chat_list project="monoid" returns only monoid chats with project & tags.
    const named = await callMcp("chat_list", { project: "monoid" });
    assert.match(named, /Named Monoid/);
    assert.match(named, /project: monoid/);
    assert.match(named, /tags: bug/);
    assert.doesNotMatch(named, /Null Unclassified/);

    // 3. offset pagination slices cleanly and reports next offset when more exist.
    const page1 = await callMcp("chat_list", { compact: true, limit: 2, offset: 0 });
    assert.match(page1, /next offset=2/);
    const page2 = await callMcp("chat_list", { compact: true, limit: 2, offset: 2 });
    assert.notEqual(page1, page2);
    const pageEnd = await callMcp("chat_list", { compact: true, limit: 10, offset: 2 });
    assert.doesNotMatch(pageEnd, /next offset=/);

    // 4. project_manage propose -> GET /threads/:id/entries surfaces pending proposal -> resolve confirm creates project.
    const propOut = await callMcp("project_manage", { action: "propose", args: { name: "ProposedProj", note: "new stream" } });
    assert.ok(propOut.includes("ProposedProj") || propOut.includes("proposed") || propOut.includes("ok"), propOut);
    const callerTid = sCaller.json.thread.id as number;
    const ent = await ask("GET", `/threads/${callerTid}/entries`);
    assert.equal(ent.status, 200, ent.text);
    const propEntry = ent.json?.entries?.find((e: any) => e.proposal?.name === "ProposedProj");
    assert.ok(propEntry, `expected proposal entry in GET /threads/:id/entries: ${ent.text}`);
    assert.equal(propEntry.proposal.status, "pending");

    const resolved = await ask("POST", `/threads/${callerTid}/proposals/${propEntry.n}/resolve`, { action: "accept" });
    assert.equal(resolved.status, 200, resolved.text);
    const infoAfterProp = await ask("GET", "/projects/info");
    assert.ok(infoAfterProp.text.includes("ProposedProj"), infoAfterProp.text);

    // 5. GET /threads/:id projects project, projectLocked=true & tags; POST /projects/merge merges monoid -> merge-dst.
    const thNamed = await ask("GET", `/threads/${tidNamed}`);
    assert.equal(thNamed.status, 200, thNamed.text);
    assert.equal(thNamed.json?.project, "monoid");
    assert.equal(thNamed.json?.projectLocked, true);
    assert.deepEqual(thNamed.json?.tags, ["bug"]);

    const merged = await ask("POST", "/projects/merge", { from: "monoid", to: "merge-dst" });
    assert.equal(merged.status, 200, merged.text);
    const thAfterMerge = await ask("GET", `/threads/${tidNamed}`);
    assert.equal(thAfterMerge.json?.project, "merge-dst");
    const chatsAfter = await ask("GET", "/chats");
    assert.equal(chatsAfter.status, 200, chatsAfter.text);
    assert.ok(chatsAfter.text.includes("merge-dst"), chatsAfter.text);
    } finally {
      await ep2.close();
      await station2.stop();
    }
  }
});
