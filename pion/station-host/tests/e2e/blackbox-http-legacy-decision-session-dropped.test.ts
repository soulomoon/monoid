// Black-box HTTP member-door parity tests: automatic decisions resilience after dropping decision_checks_session
// (corresponds to station/test/legacy-decision-session-dropped.test.ts: explicitly verifies
// `decision_checks_session` index exists, drops it, restarts the Pion station binary, and asserts
// GET /overview automaticDecisions.policy reports accurate `checked` and option `count` for seeded
// decision_checks rows) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /overview automaticDecisions recovers cleanly after dropping decision session index and restart", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  // First boot: initialize schema, create a session, and save a custom automatic-decisions policy.
  let skey = "";
  let station = await launch(a.data, a.app, env);
  let ep = await bound();
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const sBody = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Decision Chat" }));
    const created = await adminRaw(owner.conn, "POST", "/sessions", {
      "content-type": "application/json",
      "stillfail-lang": "en",
      "content-length": String(sBody.length),
    }, sBody);
    assert.equal(created.status, 200, created.body.toString("utf8"));
    skey = JSON.parse(created.body.toString("utf8")).key as string;

    const body = Buffer.from(JSON.stringify({
      policy: "Drop-index recovery rule",
      options: [
        { id: "done", name: "Done", rubric: "Finished", archive: true },
        { id: "open", name: "Open", rubric: "Active", archive: false },
      ],
    }));
    const put = await adminRaw(owner.conn, "PUT", "/automatic-decisions/policy", {
      "content-type": "application/json",
      "stillfail-lang": "en",
      "content-length": String(body.length),
    }, body);
    assert.equal(put.status, 200, put.body.toString("utf8"));
  } finally {
    await ep.close();
    await station.stop();
  }

  // Seed decision_checks rows (w1 session + a w2 session), verify `decision_checks_session` index exists, then explicitly drop it.
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const now = Date.now();
    db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('other-w2-session', 'ember', 'w2', 'claude', 'cc', '/work', 'tok-other', ?, ?, 'w2')").run(now - 5000, now - 5000);
    const putCheck = db.prepare("INSERT INTO decision_checks(session, created_at, result) VALUES (?, ?, ?)");
    putCheck.run(skey, now - 1000, '{"result":{"selected":"done"}}');
    for (let i = 0; i < 10; i++) putCheck.run("other-w2-session", now - 2000 - i, "{}");

    const beforeIdx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='decision_checks_session'").get() as { name: string } | undefined;
    assert.equal(beforeIdx?.name, "decision_checks_session", "expected decision_checks_session index to exist before drop");
    db.exec("DROP INDEX decision_checks_session");
    const afterIdx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='decision_checks_session'").get() as { name: string } | undefined;
    assert.equal(afterIdx, undefined, "decision_checks_session index must be dropped before restart");
  } finally {
    db.close();
  }

  // Second boot: station reopens store, rebuilds `decision_checks_session`, and serves GET /overview with real checked/count.
  station = await launch(a.data, a.app, env);
  ep = await bound();
  try {
    const port = await given("mesh listening 2", () => station.meshPort(), station.err);
    await given("online 2", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ov = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(ov.status, 200, ov.body.toString("utf8"));
    const parsed = JSON.parse(ov.body.toString("utf8"));
    assert.equal(parsed?.automaticDecisions?.policy?.text, "Drop-index recovery rule");
    assert.equal(parsed?.automaticDecisions?.policy?.checked, 1, JSON.stringify(parsed?.automaticDecisions));
    const doneOpt = parsed?.automaticDecisions?.policy?.options?.find((o: any) => o.id === "done");
    const openOpt = parsed?.automaticDecisions?.policy?.options?.find((o: any) => o.id === "open");
    assert.equal(doneOpt?.count, 1, JSON.stringify(parsed?.automaticDecisions));
    assert.equal(openOpt?.count, 0, JSON.stringify(parsed?.automaticDecisions));

    // Verify `decision_checks_session` index was rebuilt on disk and EXPLAIN QUERY PLAN uses it (bounded scan),
    // even while a concurrent WAL reader holds an open snapshot alongside concurrent GET /overview calls.
    const walReader = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      walReader.exec("BEGIN");
      const snap = walReader.prepare("SELECT COUNT(*) AS c FROM decision_checks").get() as { c: number };
      assert.ok(snap.c >= 11);
      const [ovA, ovB] = await Promise.all([
        adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" }),
        adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" }),
      ]);
      assert.equal(ovA.status, 200);
      assert.equal(ovB.status, 200);
      assert.equal(JSON.parse(ovA.body.toString("utf8"))?.automaticDecisions?.policy?.checked, 1);
      assert.equal(JSON.parse(ovB.body.toString("utf8"))?.automaticDecisions?.policy?.checked, 1);
      walReader.exec("COMMIT");

      const rebuilt = walReader.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='decision_checks_session'").get() as { name: string } | undefined;
      assert.equal(rebuilt?.name, "decision_checks_session", "expected decision_checks_session index to be rebuilt on restart");
      const plan = walReader.prepare("EXPLAIN QUERY PLAN SELECT result FROM decision_checks WHERE session = ?").all(skey) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("decision_checks_session")), `expected EXPLAIN QUERY PLAN to use decision_checks_session, got ${JSON.stringify(plan)}`);
    } finally {
      walReader.close();
    }
  } finally {
    await ep.close();
    await station.stop();
  }
});
