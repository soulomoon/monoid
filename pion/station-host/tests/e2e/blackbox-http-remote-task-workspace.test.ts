// Black-box HTTP member-door parity tests (Batch 5C): remote-task-workspace.test.ts
// (GET /jobs & /jobs/:id/log workspace isolation for remote:<workspace>:<station>:<session> tasks
// across home, joined, and foreign workspaces, malformed remote keys falling back to home, and
// queued vs running job projection) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /jobs and /jobs/:id/log isolate remote:<ws>:<st>:<sess> tasks by workspace", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const home = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-home", email: "home@example.com" }));
    const joined = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-join", email: "join@example.com" }));
    assert.ok(home.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof home, method: string, path: string) => {
      const r = await adminRaw(c.conn, method, path, { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // Seed remote & malformed & local jobs in SQLite.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES (?, 'ember', 'thread', 'claude', 'cc', '/w', ?, 1, 1, ?)").run("local-w1", "tok-w1", null);
      db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES (?, 'ember', 'thread', 'claude', 'cc', '/w', ?, 1, 1, ?)").run("local-w2", "tok-w2", "w2");

      const ins = db.prepare(`INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch, queued, screen)
        VALUES (?, ?, ?, 'true', '/', NULL, ?, 'running', NULL, NULL, ?, NULL, 0, '/dev/null', 0, ?, 0)`);
      const rows: [string, string, number, number][] = [
        ["j-rem-w1", "remote:w1:st:a", 1000, 0],
        ["j-rem-w1-q", "remote:w1:st:q", 1001, 1],
        ["j-rem-w2", "remote:w2:st:b", 1002, 0],
        ["j-rem-w2-colon", "remote:w2:st:g:h", 1003, 0],
        ["j-rem-w3", "remote:w3:st:c", 1004, 0],
        ["j-bad-1", "remote:w2", 1005, 0],
        ["j-bad-2", "remote::st:e", 1006, 0],
        ["j-nobody", "nobody", 1007, 0],
        ["j-loc-w1", "local-w1", 1008, 0],
        ["j-loc-w2", "local-w2", 1009, 0],
      ];
      for (const [id, sk, startedAt, queued] of rows) {
        ins.run(id, sk, id, `tok-${id}`, startedAt, queued);
      }
    } finally {
      db.close();
    }

    // Home workspace (w1) sees w1 remote jobs, malformed remote keys, nobody, and local-w1 — never w2 or w3.
    const homeJobs = await ask(home, "GET", "/jobs");
    assert.equal(homeJobs.status, 200, homeJobs.text);
    assert.ok(Array.isArray(homeJobs.json), homeJobs.text);
    const homeList = homeJobs.json as any[];
    const homeIds = homeList.map((j) => j.id).sort();
    assert.deepEqual(homeIds, ["j-bad-1", "j-bad-2", "j-loc-w1", "j-nobody", "j-rem-w1", "j-rem-w1-q"], homeJobs.text);
    const qJob = homeList.find((j) => j.id === "j-rem-w1-q");
    const rJob = homeList.find((j) => j.id === "j-rem-w1");
    assert.equal(qJob.queued, true, "queued job must expose queued=true");
    assert.equal("queued" in rJob, false, "non-queued job must omit queued");

    // Joined workspace (w2) sees strictly w2 remote jobs and local-w2 — never w1, w3, or malformed keys.
    const joinedJobs = await ask(joined, "GET", "/jobs");
    assert.equal(joinedJobs.status, 200, joinedJobs.text);
    assert.ok(Array.isArray(joinedJobs.json), joinedJobs.text);
    const joinedList = joinedJobs.json as any[];
    const joinedIds = joinedList.map((j) => j.id).sort();
    assert.deepEqual(joinedIds, ["j-loc-w2", "j-rem-w2", "j-rem-w2-colon"], joinedJobs.text);

    // Same-workspace positive controls for /jobs/:id/log -> 200.
    assert.equal((await ask(home, "GET", "/jobs/j-rem-w1/log")).status, 200);
    assert.equal((await ask(joined, "GET", "/jobs/j-rem-w2/log")).status, 200);

    // Cross-workspace per-job path checks -> 404 (elsewhere).
    assert.equal((await ask(home, "GET", "/jobs/j-rem-w2/log")).status, 404);
    assert.equal((await ask(home, "GET", "/jobs/j-rem-w3/log")).status, 404);
    assert.equal((await ask(joined, "GET", "/jobs/j-rem-w1/log")).status, 404);
    assert.equal((await ask(joined, "GET", "/jobs/j-bad-1/log")).status, 404);
    assert.equal((await ask(joined, "GET", "/jobs/j-rem-w3/log")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
