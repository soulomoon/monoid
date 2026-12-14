// Black-box HTTP member-door parity tests: automatic decisions resilience after dropping decision_checks_session
// (corresponds to station/test/legacy-decision-session-dropped.test.ts: explicitly verifies
// `decision_checks_session` index exists, drops it, restarts the Pion station binary, and asserts
// GET /overview automaticDecisions.policy reports accurate `checked` and option `count` for seeded
// decision_checks rows) against `stillfail-station-pion`; and with the station running, its session lookup removed
// under it while another connection writes decisions: overviews asked at once all resume with the latest.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { decisionSessionIndexStep } from "../../../../station/test/reference/backfill/legacy-decision-session.ts";
import { decisionTimeIndexStep } from "../../../../station/test/reference/backfill/legacy-decision-time.ts";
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

test("blackbox HTTP: overviews resume after the decisions' session lookup is removed while the station runs, with what another connection wrote meanwhile", { skip, timeout: 60000 }, async () => {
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
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const old = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      assert.equal(r.status, 200, `${method} ${path}: ${r.body.toString("utf8")}`);
      return JSON.parse(r.body.toString("utf8"));
    };
    const key = (await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Decided" })).key as string;
    await ask("PUT", "/automatic-decisions/policy", {
      policy: "Live drop rule",
      options: [{ id: "before", name: "Before", rubric: "b", archive: false }, { id: "landed", name: "Landed", rubric: "l", archive: true }],
    });
    const put = old.prepare("INSERT INTO decision_checks(session,created_at,result) VALUES(?,?,?)");
    const counts = (o: any) => ({ checked: o.automaticDecisions.policy.checked, before: o.automaticDecisions.policy.options.find((x: any) => x.id === "before").count, landed: o.automaticDecisions.policy.options.find((x: any) => x.id === "landed").count });
    // ("other": another workspace's chat, its decisions none of this one's)
    old.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('other', 'ember', 'thread', 'claude', 'cc', '/work', 'tok-other', 1, 1, 'w2')").run();
    put.run(key, Date.now(), '{"result":{"selected":"before"}}');
    for (let n = 0; n < 130; n++) put.run("other", Date.now(), "{}");
    assert.deepEqual(counts(await ask("GET", "/overview")), { checked: 1, before: 1, landed: 0 });
    // The lookup removed under the running station, another connection deciding again meanwhile: overviews asked at
    // once answer with the latest decision, as many times as asked.
    const index = old.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='decision_checks' AND sql LIKE '%session%'").all() as { name: string }[];
    assert.ok(index.length > 0, "a session lookup to remove");
    for (const { name } of index) old.exec(`DROP INDEX ${name}`);
    put.run(key, Date.now() + 1, '{"result":{"selected":"landed"}}');
    for (let n = 0; n < 65; n++) put.run("other", Date.now(), "{}");
    for (let round = 0; round < 2; round++) {
      const both = await Promise.all([ask("GET", "/overview"), ask("GET", "/overview")]);
      for (const o of both) assert.deepEqual(counts(o), { checked: 1, before: 0, landed: 1 }, `asked ${round + 1}`);
    }
  } finally {
    old.close();
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: a Node-made store whose decisions' session lookup (its own, a shared time one, or a separate one) was removed, with or without its time lookup, opens and its overview counts what another connection decides", { skip, timeout: 90000 }, async () => {
  for (const mode of ["native", "shared", "separate"] as const) {
    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
    const p = await plane(() => ({ ...membership, workspaces: [] }));
    mkdirSync(join(a.data, "mesh"), { recursive: true });
    writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
    // The Node station's store: a chat of this workspace decided once among 130 decisions of another's, its session
    // lookup taken out as the mode says (the shared one with the time lookup gone too), as legacy-decision-session-
    // dropped.test.ts makes them.
    const path = join(a.data, "stillfail.db");
    const now = Date.now();
    {
      const made = Store.open(path);
      try {
        made.insertSession({ key: "mine", ws: "w1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work", token: "mine", createdAt: now - 10_000, lastActiveAt: now - 10_000 } as any);
        made.insertSession({ key: "other", ws: "w2", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work", token: "other", createdAt: now - 10_000, lastActiveAt: now - 10_000 } as any);
        const put = made.db.prepare("INSERT INTO decision_checks(session,created_at,result) VALUES(?,?,?)");
        put.run("mine", now - 5000, '{"result":{"selected":"keep"}}');
        for (let n = 0; n < 130; n++) put.run("other", now - 4000, "{}");
        if (mode !== "native") made.db.exec("DROP INDEX decision_checks_session");
        if (mode === "shared") made.db.exec("DROP INDEX decision_checks_lately");
      } finally { made.close(); }
      // Opened again (as the Node station after an update): its legacy lookups made, then one taken out.
      const again = Store.open(path);
      try {
        if (mode === "shared") while (!decisionTimeIndexStep(again.db).done) { /* prepare */ }
        if (mode === "separate") while (!decisionSessionIndexStep(again.db).done) { /* prepare */ }
        again.db.exec(`DROP INDEX ${mode === "native" ? "decision_checks_session" : mode === "shared" ? "legacy_decision_time_by_session" : "legacy_decision_session_by_session"}`);
      } finally { again.close(); }
    }
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const old = new DatabaseSync(path, { timeout: 5000 });
    try {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(owner.helloReply.ok);
      const overview = async () => {
        const r = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
        assert.equal(r.status, 200, r.body.toString("utf8"));
        const o = JSON.parse(r.body.toString("utf8")).automaticDecisions.policy;
        return { checked: o.checked, ...Object.fromEntries(o.options.map((x: any) => [x.id, x.count])) };
      };
      // Opened and asked at once, twice: both answered with this workspace's one decision.
      const first = await Promise.all([overview(), overview()]);
      for (const o of first) assert.deepEqual(o, { checked: 1, archive: 0, keep: 1 }, mode);
      // Another connection decides again (the older process before it handed over), and takes the lookups out again
      // as the station runs (its session ones, then the time one too): what is asked then counts the latest.
      const put = old.prepare("INSERT INTO decision_checks(session,created_at,result) VALUES(?,?,?)");
      for (const round of [0, 1]) {
        const lookups = old.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('decision_checks','legacy_decision_session','legacy_decision_session_repair','legacy_decision_time') AND (sql LIKE '%session%'${round === 1 ? " OR name = 'decision_checks_lately'" : ""})`).all() as { name: string }[];
        for (const { name } of lookups) old.exec(`DROP INDEX IF EXISTS ${name}`);
        put.run("mine", Date.now(), `{"result":{"selected":"${round === 0 ? "archive" : "keep"}"}}`);
        for (let n = 0; n < 65; n++) put.run("other", Date.now(), "{}");
        const both = await Promise.all([overview(), overview()]);
        for (const o of both) assert.deepEqual(o, round === 0 ? { checked: 1, archive: 1, keep: 0 } : { checked: 1, archive: 0, keep: 1 }, `${mode}, removed again ${round + 1}`);
      }
    } finally {
      old.close();
      await ep.close();
      await station.stop();
    }
  }
});
