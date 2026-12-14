// Black-box HTTP member-door parity tests (Batch 9A): POST /threads/:id/report
// (corresponds to station/test/feedback-notice.test.ts: reporting a station failure notice
// to still.fail cloud /v1/feedback, viewer allowed to report, stable-key deduplication,
// refusing non-failure notices / missing n / unknown threads with 404/400, and propagating
// cloud 429 refusal as 502) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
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
    // The agents' variables: only their names go in a report.
    agentEnv: { HTTP_PROXY: "http://proxy.example:3128", HTTPS_PROXY: "http://proxy.example:3128" },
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

  const home = fresh("home");
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", HOME: home };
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

    // The station's log: the session's lines of the turn's time go (not an hour before, not another session's, not the
    // mesh's), the agent's runtime warnings and its profile's too, the home directory scrubbed.
    const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
    appendFileSync(join(a.data, "stillfail.log"), [
      `${iso(-3_600_000)}  WARN agents::claude: claude turn error session=${skey} error=old`,
      `${iso(-1000)}  INFO session: turn started session=${skey}`,
      `${iso(-900)}  WARN agents::claude: claude turn error error={"message":"workspace routing discovery timed out"} cwd=${home}/work`,
      `${iso(-800)}  WARN agents::claude: a claude process not replaced profile=cc error=busy`,
      `${iso(-700)}  INFO session: turn started session=other`,
      `${iso(-600)}  INFO mesh: not held`,
    ].join("\n") + "\n");

    // 1. Member reports failure notice -> 200 { number: 12 }, payload carries title/area/reporter/context.
    const r1 = await ask(member, "POST", `/threads/${tid}/report`, { n: failN });
    assert.equal(r1.status, 200, r1.text);
    assert.deepEqual(r1.json, { number: 12 });
    assert.equal(feedbackPosts.length, 1);
    assert.equal(feedbackPosts[0].area, "station");
    assert.equal(feedbackPosts[0].title, "other: workspace routing discovery timed out");
    assert.match(String(feedbackPosts[0].reporter ?? ""), /ada@example\.com/);
    assert.equal(feedbackPosts[0].context?.session, skey);
    const report = feedbackPosts[0];
    assert.equal(report.reporter, "Lin (ada@example.com), from the chat", "the name the credential carries");
    assert.match(report.body, /> 本轮出错：workspace routing discovery timed out\n> more/, report.body);
    // When and the turn's times as ISO instants, as Node's `new Date(ms).toISOString()`.
    const isoRe = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
    assert.match(report.body, new RegExp(`\\*\\*When\\*\\*: ${isoRe}\\n`), report.body);
    assert.match(report.body, new RegExp(`\\*\\*Turn\\*\\*: message, ${isoRe} to ${isoRe}\\n`), report.body);
    assert.match(report.body, /\*\*Failure\*\*: other: workspace routing discovery timed out/, report.body);
    assert.match(report.body, /\*\*Agent\*\*: claude, profile cc, model claude-opus-5-5/, report.body);
    assert.match(report.body, /station 0\.1\.1300/, report.body);
    assert.match(report.body, /names only\): HTTPS_PROXY, HTTP_PROXY/, report.body);
    assert.deepEqual(report.context.agentEnv, ["HTTPS_PROXY", "HTTP_PROXY"]);
    assert.equal(report.context.software?.station, "0.1.1300", JSON.stringify(report.context));
    assert.equal(typeof report.context.os, "string");
    assert.equal(typeof report.context.arch, "string");
    const t = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let threadName = "", connect = "";
    try {
      const row = t.prepare("SELECT channel, thread_ts FROM threads WHERE id = ?").get(tid) as { channel: string; thread_ts: string };
      threadName = `${row.channel}/${row.thread_ts}`;
      connect = (t.prepare("SELECT connect FROM sessions WHERE key = ?").get(skey) as { connect: string }).connect;
    } finally { t.close(); }
    assert.deepEqual(
      { ...report.context, os: undefined, arch: undefined, software: undefined, link: undefined },
      { os: undefined, arch: undefined, software: undefined, link: undefined, notice: { thread: tid, n: failN }, agentEnv: ["HTTPS_PROXY", "HTTP_PROXY"], session: skey, connect, runtime: "claude", profile: "cc", model: "claude-opus-5-5", thread: threadName, version: "0.1.1300", workspace: "w1" },
    );
    const lines = String(report.logs ?? "").split("\n");
    assert.equal(lines.length, 3, String(report.logs));
    assert.match(lines[0]!, new RegExp(`turn started session=${skey}$`));
    assert.match(lines[1]!, /discovery timed out.*cwd=~\/work$/);
    assert.match(lines[2]!, /not replaced profile=cc/);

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
    assert.equal((await ask(member, "POST", `/threads/${tid}/report`, { n: calmN + 100 })).status, 404, "no such entry");
    const badN = await ask(member, "POST", `/threads/${tid}/report`, { n: "x" });
    assert.equal(badN.status, 400, badN.text);
    assert.deepEqual(badN.json, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } });
    assert.equal(feedbackPosts.length, 2, "nothing sent for a refused report");

    // Log lines: the newest kept, under the size the cloud takes (300 lines, 48 KiB).
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    let failN2 = 0;
    try {
      const now = Date.now();
      db2.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail) VALUES (?, ?, 'message', ?, ?, 'failed', ?)")
        .run("t-fail-2", skey, now - 20_000, now - 1000, "other: boom");
      failN2 = Number((db2.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number }).m) + 1;
      db2.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'station', 'station', ?, ?)")
        .run(tid, failN2, "1.5", "⚠️ 本轮出错：boom", now - 900);
    } finally { db2.close(); }
    const t0 = Date.now() - 10_000;
    appendFileSync(join(a.data, "stillfail.log"), Array.from({ length: 1000 }, (_, i) => `${new Date(t0 + i).toISOString()}  INFO session: step ${i} session=${skey} ${"x".repeat(200)}`).join("\n") + "\n");
    const r3 = await ask(member, "POST", `/threads/${tid}/report`, { n: failN2 });
    assert.equal(r3.status, 200, r3.text);
    assert.equal(feedbackPosts.length, 3);
    const kept = String(feedbackPosts[2].logs ?? "").split("\n");
    assert.ok(kept.length <= 300, String(kept.length));
    assert.ok(Buffer.byteLength(kept.join("\n")) <= 48 * 1024, String(Buffer.byteLength(kept.join("\n"))));
    assert.match(kept.at(-1)!, /step 999 /);

    // 4. Cloud 429 refusal surfaces as 502 with error message.
    failCloud = true;
    const rFail = await ask(member, "POST", `/threads/${tid}/report`, { n: failN });
    assert.equal(rFail.status, 502, rFail.text);
    assert.match(String(rFail.json?.error ?? ""), /Couldn't send it to still\.fail: still\.fail cloud answered 429/, rFail.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
