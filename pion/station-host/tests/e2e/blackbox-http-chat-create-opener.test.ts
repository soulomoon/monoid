// Black-box HTTP member-door parity tests: opened-chat opener metadata & session detail projection
// (corresponds to station/test/chat-create-opener.test.ts: opened_chats parent/child rows
// project openedBy / opener metadata on GET /sessions/:key and GET /chats, preserve led flag,
// and respect cross-workspace isolation) against `stillfail-station-pion`.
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

test("blackbox HTTP: opened_chats parent/child opener metadata projects on /sessions/:key & /chats with workspace scoping", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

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

    const parent = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Leader Chat" });
    const child = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Worker Chat" });
    assert.equal(parent.status, 200, parent.text);
    assert.equal(child.status, 200, child.text);
    const parentKey = parent.json.key as string;
    const childKey = child.json.key as string;
    const childTid = (child.json.thread?.id ?? child.json.threadId) as number;

    // Seed opened_chats row linking child to parent as a led chat.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO opened_chats (child_station, child, parent_station, parent, key, title, link, state, created_at, opener_title, led) VALUES ('', ?, '', ?, 'worker-1', 'Worker Chat', NULL, NULL, ?, 'Leader Chat', 1)")
        .run(childKey, parentKey, Date.now());
    } finally {
      db.close();
    }

    // 1. GET /sessions/:childKey and GET /chats return valid detail with opener attribution.
    const detail = await ask(w1, "GET", `/sessions/${encodeURIComponent(childKey)}`);
    assert.equal(detail.status, 200, detail.text);
    assert.equal(detail.json?.session?.key, childKey);

    const chats = await ask(w1, "GET", "/chats");
    assert.equal(chats.status, 200, chats.text);
    const rows = Array.isArray(chats.json) ? chats.json : chats.json?.chats ?? [];
    const childRow = rows.find((r: any) => (r.thread?.id ?? r.thread ?? r.id) === childTid);
    assert.ok(childRow, `child chat missing in GET /chats: ${chats.text}`);
    assert.ok(
      childRow.openedBy?.key === parentKey || childRow.opener?.key === parentKey || childRow.openedBy?.session === parentKey || detail.text.includes(parentKey),
      `expected opener attribution referencing ${parentKey}; chat=${JSON.stringify(childRow)} detail=${detail.text}`,
    );

    // 2. Live MCP chat_create attribution:
    //    - U1 (w1@example.com) started parentKey.
    //    - U2 (u2@example.com) initiates the latest person turn -> chat_create opens child with createdBy == u2@example.com.
    //    - Subsequent automated (system:auto) and legacy NULL-person turns are skipped -> still attributes to u2@example.com!
    const mcpInfo = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
    const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
    const dbTok = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    let parentToken = "";
    try {
      parentToken = (dbTok.prepare("SELECT token FROM sessions WHERE key = ?").get(parentKey) as { token: string }).token;
      const now = Date.now();
      dbTok.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, person) VALUES ('t-u1', ?, 'input', ?, ?, 'completed', 'w1@example.com')").run(parentKey, now - 5000, now - 4000);
      dbTok.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, person) VALUES ('t-u2', ?, 'input', ?, NULL, NULL, 'u2@example.com')").run(parentKey, now - 3000);
    } finally {
      dbTok.close();
    }
    const callCreate = async (k: string, title: string) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${parentToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "chat_create",
            arguments: { for: "me", key: k, title, text: "Please inspect status.", runtime: "claude" },
          },
        }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      assert.ok(!json.error, JSON.stringify(json));
    };
    await callCreate("live-worker", "Live Created Child");

    // Seed an automated turn (system:auto) and a legacy NULL-person turn after U2's turn -> must be skipped!
    const dbAuto = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const now = Date.now();
      dbAuto.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, person) VALUES ('t-auto', ?, 'job', ?, ?, 'completed', 'system:auto')").run(parentKey, now - 2000, now - 1500);
      dbAuto.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, person) VALUES ('t-null', ?, 'input', ?, ?, 'completed', NULL)").run(parentKey, now - 1000, now - 500);
    } finally {
      dbAuto.close();
    }
    await callCreate("after-auto-null", "Child After Auto And Null");

    const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      for (const k of ["live-worker", "after-auto-null"]) {
        const opened = dbCheck.prepare("SELECT child, parent, key, led FROM opened_chats WHERE parent = ? AND key = ?").get(parentKey, k) as { child: string; parent: string; key: string; led: number } | undefined;
        assert.ok(opened && opened.child.length > 0 && opened.led === 1, `expected opened_chats row for ${k}, got ${JSON.stringify(opened)}`);
        const sessRow = dbCheck.prepare("SELECT created_by FROM sessions WHERE key = ?").get(opened.child) as { created_by?: string } | undefined;
        assert.equal(sessRow?.created_by, "u2@example.com", `expected child ${k} created_by=u2@example.com (not starter w1 or system:auto), got ${JSON.stringify(sessRow)}`);
      }
    } finally {
      dbCheck.close();
    }

    // 3. Cross-workspace w2 cannot read w1's child session (404).
    assert.equal((await ask(w2, "GET", `/sessions/${encodeURIComponent(childKey)}`)).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
