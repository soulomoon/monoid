// Black-box HTTP member-door parity tests: job log tailing & bounds
// (corresponds to station/test/jobs-logs.test.ts: GET /jobs/:id/log returns the tail of a job's
// log file bounded by `?lines=`, handles missing log files cleanly, allows viewer read access,
// returns 404 for unknown jobs, and enforces cross-workspace isolation) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /jobs/:id/log tails lines with ?lines= bound, allows viewer & isolates workspaces", { skip, timeout: 60000 }, async () => {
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

    const created = await ask(w1Member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Logs Chat" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;

    const logDir = join(a.data, "jobs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "j-log-1.log");
    const lines = Array.from({ length: 20 }, (_, i) => `log-entry-${i + 1}`);
    writeFileSync(logPath, lines.join("\n") + "\n");

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const now = Date.now();
      db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch) VALUES (?, ?, ?, ?, ?, NULL, ?, 'exited', NULL, 0, ?, ?, 0, ?, 0)")
        .run("j-log-1", skey, "tail-test", "echo", a.data, "tok-j-log-1", now - 2000, now - 1000, logPath);
    } finally {
      db.close();
    }

    // 1. Tail last 3 lines -> includes log-entry-18..20, omits log-entry-1.
    const tail3 = await ask(w1Member, "GET", "/jobs/j-log-1/log?lines=3");
    assert.equal(tail3.status, 200, tail3.text);
    const body3 = typeof tail3.json?.log === "string" ? tail3.json.log : tail3.text;
    assert.ok(body3.includes("log-entry-20") && body3.includes("log-entry-18"), body3);
    assert.ok(!body3.includes("log-entry-1\n"), `should only return last 3 lines: ${body3}`);

    // 2. Viewer is allowed to read job logs.
    const tailViewer = await ask(w1Viewer, "GET", "/jobs/j-log-1/log?lines=2");
    assert.equal(tailViewer.status, 200, tailViewer.text);

    // 3. Unknown job and cross-workspace w2 return 404.
    assert.equal((await ask(w1Member, "GET", "/jobs/no-such-job/log")).status, 404);
    assert.equal((await ask(w2Owner, "GET", "/jobs/j-log-1/log")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
