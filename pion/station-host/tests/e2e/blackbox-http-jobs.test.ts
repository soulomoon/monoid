// Black-box HTTP member-door parity tests: background jobs listing, stop & forget routes
// (corresponds to station/test/jobs.test.ts: GET /jobs, GET /sessions/:key/jobs,
// POST /jobs/:id/stop, DELETE /sessions/:key/jobs enforce job lifecycle projection,
// ended-job cleanup, RBAC, 404 unknown job/session & cross-workspace isolation)
// against `stillfail-station-pion`.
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

test("blackbox HTTP: /jobs, /sessions/:key/jobs, /jobs/:id/stop & DELETE /sessions/:key/jobs enforce lifecycle, RBAC & workspace scoping", { skip, timeout: 60000 }, async () => {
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
    const w1Member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1Member.helloReply.ok && w1Viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof w1Member, method: string, path: string, body?: unknown) => {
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

    const created = await ask(w1Member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Jobs Chat" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;

    // Seed one running job (visible on GET /jobs and /sessions/:key/jobs) and one exited job (visible on /sessions/:key/jobs, forgotten by DELETE).
    const logDir = join(a.data, "jobs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "j-done-1.log");
    writeFileSync(logPath, "line-1\nline-2\n");
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const now = Date.now();
      db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch) VALUES (?, ?, ?, ?, ?, NULL, ?, 'running', NULL, NULL, ?, NULL, 0, ?, 0)")
        .run("j-run-1", skey, "live-watch", "sleep 60", a.data, "tok-j-run-1", now - 1500, logPath);
      db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch) VALUES (?, ?, ?, ?, ?, NULL, ?, 'exited', NULL, 0, ?, ?, 0, ?, 0)")
        .run("j-done-1", skey, "build-check", "echo ok", a.data, "tok-j-done-1", now - 2000, now - 1000, logPath);
    } finally {
      db.close();
    }

    // 1. GET /jobs returns active running job to w1 member & omits ended job; GET /sessions/:key/jobs returns both to w1 viewer; w2 sees neither.
    const jAll = await ask(w1Member, "GET", "/jobs");
    assert.equal(jAll.status, 200, jAll.text);
    const allList = Array.isArray(jAll.json) ? jAll.json : jAll.json?.jobs ?? [];
    assert.ok(allList.some((j: any) => j.id === "j-run-1" && j.state === "running"), jAll.text);
    assert.equal(allList.some((j: any) => j.id === "j-done-1"), false, `GET /jobs should list active jobs only: ${jAll.text}`);

    const jSess = await ask(w1Viewer, "GET", `/jobs?session=${encodeURIComponent(skey)}`);
    assert.equal(jSess.status, 200, jSess.text);
    const sessList = Array.isArray(jSess.json) ? jSess.json : jSess.json?.jobs ?? [];
    assert.ok(sessList.some((j: any) => j.id === "j-run-1"), jSess.text);

    // GET /sessions/:key includes both active and ended jobs for the session.
    const sDetail = await ask(w1Viewer, "GET", `/sessions/${encodeURIComponent(skey)}`);
    assert.equal(sDetail.status, 200, sDetail.text);
    const sJobs = sDetail.json?.jobs ?? [];
    assert.ok(sJobs.some((j: any) => j.id === "j-done-1" && j.state === "exited"), sDetail.text);
    assert.ok(sJobs.some((j: any) => j.id === "j-run-1" && j.state === "running"), sDetail.text);

    const jW2 = await ask(w2Owner, "GET", "/jobs");
    assert.equal(jW2.status, 200, jW2.text);
    const w2List = Array.isArray(jW2.json) ? jW2.json : jW2.json?.jobs ?? [];
    assert.ok(!w2List.some((j: any) => j.id === "j-run-1" || j.id === "j-done-1"), `w2 must not see w1 jobs: ${jW2.text}`);
    const jW2Sess = await ask(w2Owner, "GET", `/jobs?session=${encodeURIComponent(skey)}`);
    assert.ok(jW2Sess.status === 404 || (jW2Sess.status === 200 && Array.isArray(jW2Sess.json) && jW2Sess.json.length === 0), jW2Sess.text);

    // 2. RBAC & 404 on stop/delete.
    assert.equal((await ask(w1Viewer, "POST", "/jobs/j-done-1/stop", {})).status, 403);
    assert.equal((await ask(w1Viewer, "DELETE", `/sessions/${encodeURIComponent(skey)}/jobs`)).status, 403);
    assert.equal((await ask(w1Member, "POST", "/jobs/no-such-job/stop", {})).status, 404);
    assert.equal((await ask(w2Owner, "POST", "/jobs/j-done-1/stop", {})).status, 404);

    // 3. DELETE /sessions/:key/jobs forgets ended jobs for that session while keeping running jobs.
    const forgot = await ask(w1Member, "DELETE", `/sessions/${encodeURIComponent(skey)}/jobs`);
    assert.equal(forgot.status, 200, forgot.text);
    const sAfter = await ask(w1Member, "GET", `/sessions/${encodeURIComponent(skey)}`);
    assert.equal(sAfter.status, 200, sAfter.text);
    const afterList = sAfter.json?.jobs ?? [];
    assert.equal(afterList.some((j: any) => j.id === "j-done-1"), false, `ended job should be forgotten: ${sAfter.text}`);
    assert.equal(afterList.some((j: any) => j.id === "j-run-1"), true, `running job should remain: ${sAfter.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
