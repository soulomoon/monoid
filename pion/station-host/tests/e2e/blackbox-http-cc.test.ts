// Black-box HTTP member-door parity tests (Batch 5G): cc.test.ts
// (GET /threads/:id & GET /threads `cc` destination projection: unlinked chat omits `cc`,
// linked Slack threads appear sorted most-recently-active first, and multi-chat GET /threads
// prepares and projects all chats cleanly) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /threads/:id and GET /threads project linked Slack cc destinations sorted by latest activity", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member", { sub: "u-ada", email: "ada@example.com" }));
    assert.ok(member.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const s1 = await ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(s1.status, 200, s1.text);
    const key1 = s1.json.key as string;
    const tid1 = s1.json.thread.id as number;

    // 1. Unlinked chat omits `cc`.
    const g0 = await ask("GET", `/threads/${tid1}`);
    assert.equal(g0.status, 200, g0.text);
    assert.equal(g0.json.cc, undefined, "unlinked chat must omit cc");

    // 2. Link two Slack threads to key1 with distinct message timestamps.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    let sl1Id = 0;
    let sl2Id = 0;
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      const insThread = db.prepare("INSERT INTO threads (surface, channel, thread_ts, title, created_by, created_at) VALUES (?, ?, ?, NULL, 'ada', ?)");
      sl1Id = Number(insThread.run("slack:T1", "C1", "1700.000100", 1000).lastInsertRowid);
      sl2Id = Number(insThread.run("slack:T1", "C2", "1700.000200", 2000).lastInsertRowid);
      const insJoin = db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'cl', ?)");
      insJoin.run(sl1Id, key1, 1000);
      insJoin.run(sl2Id, key1, 2000);
      const insEntry = db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'station', 'station', 'here', ?)");
      insEntry.run(sl1Id, 1, "1700.000100", 1000);
      insEntry.run(sl2Id, 1, "1700.000200", 2000);
    } finally {
      db.close();
    }

    const g1 = await ask("GET", `/threads/${tid1}`);
    assert.equal(g1.status, 200, g1.text);
    assert.ok(Array.isArray(g1.json.cc), g1.text);
    assert.deepEqual(
      (g1.json.cc as any[]).map((o) => [o.thread, o.surface, o.channel, o.threadTs]),
      [
        [sl2Id, "slack:T1", "C2", "1700.000200"],
        [sl1Id, "slack:T1", "C1", "1700.000100"],
      ],
      "cc destinations must be ordered most-recently-active first",
    );

    // 3. Newer message on sl1 moves it ahead of sl2.
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db2.exec("PRAGMA busy_timeout = 5000");
      db2.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, 2, 'message', '1700.000300', 'person', 'ada', 'more', 3000)").run(sl1Id);
    } finally {
      db2.close();
    }

    const g2 = await ask("GET", `/threads/${tid1}`);
    assert.equal(g2.status, 200, g2.text);
    assert.deepEqual((g2.json.cc as any[]).map((o) => o.thread), [sl1Id, sl2Id], "more recent activity moves first");

    // 4. GET /threads with multiple chats projects `cc` on linked chat and omits it on unlinked chat.
    const s2 = await ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(s2.status, 200, s2.text);
    const tid2 = s2.json.thread.id as number;
    const list = await ask("GET", "/threads");
    assert.equal(list.status, 200, list.text);
    assert.ok(Array.isArray(list.json) && list.json.length >= 2, list.text);
    const row1 = (list.json as any[]).find((t) => t.id === tid1);
    const row2 = (list.json as any[]).find((t) => t.id === tid2);
    assert.deepEqual((row1?.cc as any[])?.map((o) => o.thread), [sl1Id, sl2Id], list.text);
    assert.equal(row2?.cc, undefined, "unlinked second chat must omit cc in GET /threads");
  } finally {
    await ep.close();
    await station.stop();
  }
});
