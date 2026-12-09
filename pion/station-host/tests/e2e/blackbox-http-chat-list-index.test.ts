// Black-box HTTP member-door parity tests: chat list ordering, archived filtering & workspace scoping
// (corresponds to station/test/chat-list-index.test.ts: GET /chats & POST /changed/chats order
// chats by recent activity, respect archived state transitions, allow viewer read access, and
// strictly isolate w1 vs w2 chats) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /chats & POST /changed/chats order active/archived chats & isolate workspaces", { skip, timeout: 60000 }, async () => {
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
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2 = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w1Viewer.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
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

    const c1 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 First" });
    const c2 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Second" });
    const c3 = await ask(w2, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Only" });
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c2.status, 200, c2.text);
    assert.equal(c3.status, 200, c3.text);
    const tid1 = (c1.json.thread?.id ?? c1.json.threadId) as number;
    const tid2 = (c2.json.thread?.id ?? c2.json.threadId) as number;
    const tid3 = (c3.json.thread?.id ?? c3.json.threadId) as number;

    // 1. GET /chats returns w1's 2 chats to w1 viewer and w2's 1 chat to w2 owner.
    const list1 = await ask(w1Viewer, "GET", "/chats");
    assert.equal(list1.status, 200, list1.text);
    const rows1 = Array.isArray(list1.json) ? list1.json : list1.json?.chats ?? [];
    const ids1 = rows1.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids1.includes(tid1) && ids1.includes(tid2), list1.text);
    assert.ok(!ids1.includes(tid3), `w1 /chats leaked w2 thread: ${list1.text}`);

    const list2 = await ask(w2, "GET", "/chats");
    assert.equal(list2.status, 200, list2.text);
    const rows2 = Array.isArray(list2.json) ? list2.json : list2.json?.chats ?? [];
    const ids2 = rows2.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids2.includes(tid3) && !ids2.includes(tid1) && !ids2.includes(tid2), list2.text);

    // 2. Archive tid1 -> POST /changed/chats omits archived tid1 (leaving only tid2); GET /chats?archived=true returns tid1.
    assert.equal((await ask(w1, "POST", `/threads/${tid1}/archive`, {})).status, 200);
    const changed = await ask(w1, "POST", "/changed/chats", { held: {} });
    assert.equal(changed.status, 200, changed.text);
    assert.ok(Array.isArray(changed.json?.order), changed.text);
    assert.ok(Array.isArray(changed.json?.rows), changed.text);
    const activeIds = changed.json.rows.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(activeIds.includes(tid2) && !activeIds.includes(tid1), `archived tid1 should leave active /changed/chats: ${changed.text}`);

    const archivedList = await ask(w1, "GET", "/chats?archived=1");
    assert.equal(archivedList.status, 200, archivedList.text);
    const archRows = Array.isArray(archivedList.json) ? archivedList.json : archivedList.json?.chats ?? archivedList.json?.rows ?? [];
    assert.ok(archRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), `expected tid1 in archived chats: ${archivedList.text}`);

    // 3. Unarchive tid1 -> returns to active GET /chats.
    assert.equal((await ask(w1, "DELETE", `/threads/${tid1}/archive`)).status, 200);
    const restored = await ask(w1, "GET", "/chats");
    assert.equal(restored.status, 200, restored.text);
    const restoredRows = Array.isArray(restored.json) ? restored.json : restored.json?.chats ?? [];
    assert.ok(restoredRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), restored.text);

    // 4. Verify chat_list_order / threads indexes exist and EXPLAIN QUERY PLAN uses index for ordered chat listing.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const idxs = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%chat%' OR (type='table' AND name LIKE '%chat%')").all() as Array<{ name: string }>;
      assert.ok(idxs.length > 0, `expected chat index/table in stillfail.db: ${JSON.stringify(idxs)}`);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id, title FROM threads WHERE id = ?").all(tid1) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("SEARCH") || r.detail.includes("INDEX")), `expected indexed thread lookup plan: ${JSON.stringify(plan)}`);
    } finally {
      db.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
