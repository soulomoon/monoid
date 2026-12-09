// Black-box HTTP member-door parity tests (Batch 9A): POST /threads/:id/report
// (corresponds to station/test/feedback-notice.test.ts: reporting a station failure notice
// to still.fail cloud /v1/feedback, viewer allowed to report, stable-key deduplication,
// refusing non-failure notices / missing n / unknown threads with 404/400, and propagating
// cloud 429 refusal as 502) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { test } from "node:test";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /threads/:id/report sends failure report, allows viewer, validates & surfaces cloud 429 as 502", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // Stable channel so feedback_offered() enables POST /threads/:id/report.
  writeFileSync(join(a.app, "BUILD"), "1300");
  writeFileSync(join(a.app, "CHANNEL"), "stable");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };

  const feedbackPosts: any[] = [];
  let failCloud = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "POST" && path === "/v1/feedback") {
        if (failCloud) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        feedbackPosts.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(feedbackPosts.length === 1 ? { number: 12 } : { number: 12, duplicate: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...membership, workspaces: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "ada@example.com", name: "Ada" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "val@example.com", name: "Val" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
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

    // Create a session & chat thread.
    const created = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Report Chat" });
    assert.equal(created.status, 200, created.text);
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;
    const skey = created.json.key as string;
    assert.ok(Number.isInteger(tid) && tid > 0, created.text);

    // Seed a failed turn, a failure notice entry (⚠️…), and a non-failure station notice in SQLite.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    let failN = 0;
    let calmN = 0;
    try {
      const now = Date.now();
      db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail) VALUES (?, ?, 'message', ?, ?, 'failed', ?)")
        .run("t-fail-1", skey, now - 2000, now - 1000, "other: workspace routing discovery timed out");
      const maxRow = db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number };
      failN = Number(maxRow.m) + 1;
      calmN = failN + 1;
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'station', 'station', ?, ?)")
        .run(tid, failN, "1.3", "⚠️ 本轮出错：workspace routing discovery timed out\nmore", now - 900);
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'station', 'station', ?, ?)")
        .run(tid, calmN, "1.4", "已停止当前任务", now - 800);
    } finally {
      db.close();
    }

    // 1. Member reports failure notice -> 200 { number: 12 }, payload carries title/area/reporter/context.
    const r1 = await ask(member, "POST", `/threads/${tid}/report`, { n: failN });
    assert.equal(r1.status, 200, r1.text);
    assert.deepEqual(r1.json, { number: 12 });
    assert.equal(feedbackPosts.length, 1);
    assert.equal(feedbackPosts[0].area, "station");
    assert.equal(feedbackPosts[0].title, "other: workspace routing discovery timed out");
    assert.match(String(feedbackPosts[0].reporter ?? ""), /ada@example\.com/);
    assert.equal(feedbackPosts[0].context?.session, skey);

    // 2. Read-only viewer is allowed to report the same notice -> same dedup key, returns { number: 12, duplicate: true }.
    const r2 = await ask(viewer, "POST", `/threads/${tid}/report`, { n: failN });
    assert.equal(r2.status, 200, r2.text);
    assert.deepEqual(r2.json, { number: 12, duplicate: true });
    assert.equal(feedbackPosts.length, 2);
    assert.equal(feedbackPosts[1].key, feedbackPosts[0].key);

    // 3. Validation & not-found: calm notice 404, missing n 400, unknown thread 404.
    assert.equal((await ask(member, "POST", `/threads/${tid}/report`, { n: calmN })).status, 404);
    assert.equal((await ask(member, "POST", `/threads/${tid}/report`, {})).status, 400);
    assert.equal((await ask(member, "POST", "/threads/999999/report", { n: failN })).status, 404);

    // 4. Cloud 429 refusal surfaces as 502 with error message.
    failCloud = true;
    const rFail = await ask(member, "POST", `/threads/${tid}/report`, { n: failN });
    assert.equal(rFail.status, 502, rFail.text);
    assert.match(String(rFail.json?.error ?? ""), /429/);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
