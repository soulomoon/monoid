// Black-box HTTP parity tests (Batch 7A): agents-door.test.ts
// (AgentsDoor HTTP /health, 404 unknown route, /mcp 401 auth & JSON-RPC initialize/tools/list/tools/call,
// /jobs/notify unknown token 400, oversized body refusal, valid running job token 200 + SQLite notice,
// and clean shutdown closing the listener) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: AgentsDoor serves /health, /mcp auth & JSON-RPC, /jobs/notify validation & delivery, and closes on stop", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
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
  let mcpUrl = "";
  let base = "";
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const mcpInfo = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
    assert.equal(typeof mcpInfo?.port, "number", JSON.stringify(mcpInfo));
    base = `http://127.0.0.1:${mcpInfo.port}`;
    mcpUrl = `${base}/mcp`;

    // 1. GET /health -> 200 ok; unknown route -> 404.
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.text()).trim(), "ok");

    const notFound = await fetch(`${base}/nothing`);
    assert.equal(notFound.status, 404);

    // 2. POST /mcp without auth and with bogus bearer token -> 401.
    const noAuth = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: "Bearer bogus-session-token", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(badAuth.status, 401);

    // 3. Positive control: create a real session via member door and call /mcp with its bearer token.
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner.helloReply.ok);
    const bodyBytes = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", title: "AgentsDoorTest" }));
    const created = await adminRaw(owner.conn, "POST", "/sessions", {
      "content-type": "application/json",
      "stillfail-lang": "en",
      "content-length": String(bodyBytes.length),
    }, bodyBytes);
    assert.equal(created.status, 200, created.body.toString("utf8"));
    const sessionKey = JSON.parse(created.body.toString("utf8")).key as string;

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sessionToken = "";
    try {
      const row = db.prepare("SELECT token FROM sessions WHERE key = ?").get(sessionKey) as { token?: string } | undefined;
      assert.ok(row?.token && row.token.length > 0, `expected session token for ${sessionKey}`);
      sessionToken = row.token;
    } finally {
      db.close();
    }

    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(initRes.status, 200);
    const initJson: any = await initRes.json();
    assert.equal(initJson.jsonrpc, "2.0");
    assert.equal(initJson.id, 1);
    assert.ok(typeof initJson.result?.protocolVersion === "string", JSON.stringify(initJson));

    const listRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listJson: any = await listRes.json();
    const toolNames = (listJson.result?.tools ?? []).map((t: any) => t.name);
    assert.ok(toolNames.includes("job_start"), `expected job_start in tools/list, got ${toolNames.join(",")}`);

    // 4. POST /jobs/notify: unknown token -> 400 { error: "unknown job token" }; oversized body -> 400 or 413.
    const badNotify = await fetch(`${base}/jobs/notify`, {
      method: "POST",
      headers: { authorization: "Bearer unknown-job-token", "content-type": "text/plain" },
      body: "built",
    });
    assert.equal(badNotify.status, 400);
    assert.deepEqual(await badNotify.json(), { error: "unknown job token" });

    // Start a real background job via MCP job_start, then notify it with its token.
    const startJobRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "job_start", arguments: { name: "notify-target", command: "sleep 30" } },
      }),
    });
    assert.equal(startJobRes.status, 200);
    const startJobJson: any = await startJobRes.json();
    assert.equal(startJobJson.result?.isError, undefined, JSON.stringify(startJobJson));
    const startedJob = JSON.parse(startJobJson.result.content[0].text) as { id: string };
    assert.ok(startedJob.id, JSON.stringify(startJobJson));

    let jobToken = "";
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = db2.prepare("SELECT token FROM jobs WHERE id = ?").get(startedJob.id) as { token?: string } | undefined;
      assert.ok(row?.token, `expected job token for ${startedJob.id}`);
      jobToken = row.token;
    } finally {
      db2.close();
    }

    // Valid job token -> 200 { ok: true }.
    const okNotify = await fetch(`${base}/jobs/notify`, {
      method: "POST",
      headers: { authorization: `Bearer ${jobToken}`, "content-type": "text/plain" },
      body: "built-ok",
    });
    assert.equal(okNotify.status, 200);
    assert.deepEqual(await okNotify.json(), { ok: true });

    // Oversized body (> 64 KiB) -> exact 400 { error: "length limit exceeded" } (parity with agents-door.test.ts:29).
    const bigNotify = await fetch(`${base}/jobs/notify`, {
      method: "POST",
      headers: { authorization: `Bearer ${jobToken}`, "content-type": "text/plain" },
      body: "x".repeat(70_000),
    });
    assert.equal(bigNotify.status, 400, `expected 400 for oversized notify, got ${bigNotify.status}`);
    assert.deepEqual(await bigNotify.json(), { error: "length limit exceeded" });

    // Verify the valid notice persisted in job_notices.
    const db3 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const notices = db3.prepare("SELECT text FROM job_notices WHERE job_id = ?").all(startedJob.id) as Array<{ text: string }>;
      assert.deepEqual(notices.map((n) => n.text), ["built-ok"]);
    } finally {
      db3.close();
    }

    // Real local HTTP POST /mcp chat_create with `files`: verifies WaitPool copy, first message attachment, and target bytes.
    const parentWsRow = (() => {
      const dbW = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        return dbW.prepare("SELECT key, workspace FROM sessions WHERE token = ?").get(sessionToken) as { key: string; workspace: string } | undefined;
      } finally {
        dbW.close();
      }
    })();
    assert.ok(parentWsRow?.workspace, "expected parent session workspace");
    const srcBrief = join(parentWsRow.workspace, "http-brief.txt");
    writeFileSync(srcBrief, "http-blackbox-mcp-file-bytes");
    const ccRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "chat_create",
          arguments: {
            for: "me",
            key: "http-mcp-files-key-1",
            runtime: "claude",
            model: "claude-opus-5-5",
            text: "child via real http /mcp",
            files: [srcBrief],
          },
        },
      }),
    });
    assert.equal(ccRes.status, 200);
    const ccJson: any = await ccRes.json();
    assert.equal(ccJson.result?.isError, undefined, JSON.stringify(ccJson));
    assert.match(String(ccJson.result?.content?.[0]?.text ?? ""), /Opened /);
    const db4 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const opened = db4.prepare("SELECT child FROM opened_chats WHERE parent = ? AND key = ? LIMIT 1").get(parentWsRow.key, "http-mcp-files-key-1") as { child?: string } | undefined;
      assert.ok(opened?.child, "expected opened_chats child row");
      const entry = db4.prepare("SELECT e.attachments FROM entries e JOIN threads th ON th.id = e.thread WHERE th.home = ? AND e.kind = 'message' ORDER BY e.n ASC LIMIT 1").get(opened.child) as { attachments?: string } | undefined;
      const atts = JSON.parse(entry?.attachments ?? "[]") as Array<{ name: string; path: string }>;
      assert.equal(atts.length, 1, `expected 1 persisted attachment, got ${entry?.attachments}`);
      assert.equal(atts[0]!.name, "http-brief.txt");
      assert.ok(atts[0]!.path.includes("/uploads/"), `expected child uploads path, got ${atts[0]!.path}`);
      assert.equal(readFileSync(atts[0]!.path, "utf8"), "http-blackbox-mcp-file-bytes");
    } finally {
      db4.close();
    }

    // Cleanly stop the background job via MCP job_stop.
    const stopJobRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "job_stop", arguments: { id: startedJob.id } },
      }),
    });
    assert.equal(stopJobRes.status, 200);
  } finally {
    await ep.close();
    await station.stop();
  }

  // 5. After station stops, AgentsDoor listener is closed and /health refuses connection.
  assert.ok(base.startsWith("http://127.0.0.1:"));
  await assert.rejects(fetch(`${base}/health`));
});
