// Black-box HTTP member-door parity tests: usage accounting survives session archive & delete
// (corresponds to station/test/usage-retire.test.ts: GET /usage returns real `rows` carrying
// seeded input/output token totals and preserves them in `rows` after archiving and deleting
// the session; note: legacy pre-quarter usage table retirement is tested in Pion unit/store tests)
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

test("blackbox HTTP: GET /usage preserves historical totals across session archive & delete", { skip, timeout: 60000 }, async () => {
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

  const station = await launch(a.data, a.app, env);
  const eps = [await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const created = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Retire Usage Chat" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare(
        "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('u-ret-1', ?, ?, 'turn-r1', ?, 'o@example.com', 'cc', 'claude', 'claude-opus-5-5', 0, 0, 2400, 0, 0, 0, 600, 1)",
      ).run(Date.now() - 1000, skey, tid);
    } finally {
      db.close();
    }

    const sumTokens = (rows: any[]) => ({
      input: rows.reduce((acc, r) => acc + Number(r?.input ?? 0), 0),
      output: rows.reduce((acc, r) => acc + Number(r?.output ?? 0), 0),
      calls: rows.reduce((acc, r) => acc + Number(r?.calls ?? 0), 0),
    });

    const before = await ask("GET", "/usage");
    assert.equal(before.status, 200, before.text);
    assert.ok(Array.isArray(before.json?.rows) && before.json.rows.length >= 1, `expected non-empty usage rows: ${before.text}`);
    assert.deepEqual(sumTokens(before.json.rows), { input: 2400, output: 600, calls: 1 }, before.text);

    // Archive and then delete the session.
    assert.equal((await ask("POST", `/threads/${tid}/archive`, {})).status, 200);
    const del = await ask("DELETE", `/sessions/${encodeURIComponent(skey)}`);
    assert.equal(del.status, 200, del.text);

    // GET /usage still returns the recorded 2400/600 tokens in `rows`.
    const after = await ask("GET", "/usage");
    assert.equal(after.status, 200, after.text);
    assert.ok(Array.isArray(after.json?.rows) && after.json.rows.length >= 1, `expected non-empty usage rows after delete: ${after.text}`);
    assert.deepEqual(sumTokens(after.json.rows), { input: 2400, output: 600, calls: 1 }, after.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: startup usage_maintenance retires legacy pre-quarter tables & triggers without recreating on restart
  {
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

    // First boot to initialize the real schema, seed a usage row + legacy pre-quarter tables/triggers, then stop cleanly.
    const first = await launch(a.data, a.app, env);
    try {
      await given("first mesh listening", () => first.meshPort(), first.err);
      await given("first online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, first.err);
    } finally {
      await first.stop();
    }

    const dbPath = join(a.data, "stillfail.db");
    const seedDb = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      seedDb.exec(`
        CREATE TABLE IF NOT EXISTS usage_detail (session TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (session, bucket)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_detail_lookup (session TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_compact_total (scope TEXT PRIMARY KEY, calls INTEGER);
        CREATE TABLE IF NOT EXISTS usage_history (scope TEXT NOT NULL, quarter INTEGER NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (scope, quarter)) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS usage_detail_add AFTER INSERT ON usage BEGIN
          INSERT INTO usage_detail VALUES (NEW.session, NEW.rowid, NEW.calls);
          INSERT OR IGNORE INTO usage_detail_lookup VALUES (NEW.session);
        END;
        CREATE TRIGGER IF NOT EXISTS usage_history_add AFTER INSERT ON usage BEGIN
          INSERT INTO usage_history VALUES ('', NEW.at / 900000, NEW.calls) ON CONFLICT DO UPDATE SET calls = calls + excluded.calls;
        END;
      `);
      seedDb.prepare(
        "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('u-legacy-1', ?, 'sess-legacy', 'turn-1', 1, 'o@example.com', 'cc', 'claude', 'claude-opus-5-5', 0, 0, 1500, 0, 0, 0, 300, 1)",
      ).run(Date.now() - 2000);
      // More than one batch of the old per-call detail (store/usage-retire.ts frees 256 a write).
      const detail = seedDb.prepare("INSERT INTO usage_detail VALUES ('sess-old', ?, 1)");
      for (let i = 0; i < 300; i++) detail.run(i);
      assert.equal((seedDb.prepare("SELECT COUNT(*) AS n FROM usage_detail").get() as { n: number }).n, 301);
    } finally {
      seedDb.close();
    }

    const legacyGone = () => {
      const db = new DatabaseSync(dbPath, { timeout: 5000 });
      try {
        const rows = db.prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('usage_detail','usage_detail_lookup','usage_compact_total','usage_history','usage_detail_add','usage_history_add')",
        ).all();
        return rows.length === 0;
      } finally {
        db.close();
      }
    };

    // Second boot: usage_maintenance_loop must stop legacy triggers and drop legacy tables while keeping usage totals intact.
    const second = await launch(a.data, a.app, env);
    const eps = [await bound()];
    try {
      const port = await given("second mesh listening", () => second.meshPort(), second.err);
      await given("second online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, second.err);
      await given("legacy usage tables and triggers retired", legacyGone, second.err);

      const owner = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(owner.helloReply.ok);
      const r = await adminRaw(owner.conn, "GET", "/usage", { "stillfail-lang": "en" });
      assert.equal(r.status, 200, r.body.toString("utf8"));
      const json = JSON.parse(r.body.toString("utf8"));
      const inputSum = (json.rows ?? []).reduce((acc: number, row: any) => acc + Number(row?.input ?? 0), 0);
      const outputSum = (json.rows ?? []).reduce((acc: number, row: any) => acc + Number(row?.output ?? 0), 0);
      assert.equal(inputSum, 1500);
      assert.equal(outputSum, 300);
      // No trigger left writing the old statistics; the contexts kept from now on.
      const db = new DatabaseSync(dbPath, { timeout: 5000 });
      try {
        const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[];
        assert.deepEqual(triggers.filter((t) => /\busage_(detail|history|compact|minute|summary)(?:_\w+)?\b|\busage_main_calls\b/.test(t.sql)
          && !/usage_compact_context|usage_minute_scope/.test(t.sql)).map((t) => t.name), []);
        for (const name of ["usage_detail", "usage_detail_lookup", "usage_compact_total", "usage_history", "usage_main_calls"]) {
          assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name), undefined, name);
        }
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_contexts'").get(), "the contexts are kept");
        // The calls go on being recorded and counted.
        db.prepare(
          "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('u-new-1', ?, 'sess-legacy', 'turn-2', 1, 'o@example.com', 'cc', 'claude', 'claude-opus-5-5', 0, 0, 500, 0, 0, 0, 100, 1)",
        ).run(Date.now() - 1000);
      } finally {
        db.close();
      }
      const r2 = await adminRaw(owner.conn, "GET", "/usage?history=1", { "stillfail-lang": "en" });
      assert.equal(r2.status, 200, r2.body.toString("utf8"));
      const j2 = JSON.parse(r2.body.toString("utf8"));
      const sum = (k: string) => (j2.rows ?? []).reduce((acc: number, row: any) => acc + Number(row?.[k] ?? 0), 0);
      assert.deepEqual([sum("calls"), sum("input"), sum("output")], [2, 2000, 400], JSON.stringify(j2.rows));
      assert.deepEqual((j2.history?.days ?? []).map((d: any) => [d.calls, d.tokens]), [[2, 2400]], JSON.stringify(j2.history));
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await second.stop();
    }

    // Third boot: reopening never restores retired legacy tables.
    const third = await launch(a.data, a.app, env);
    try {
      await given("third mesh listening", () => third.meshPort(), third.err);
      await given("third online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, third.err);
      assert.equal(legacyGone(), true, "reopening station must not restore retired usage tables");
    } finally {
      await third.stop();
    }
  }
});

test("blackbox: an interrupted retirement resumes and reopening does not restore the old statistics", { skip, timeout: 90000 }, async () => {
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a" };
  const dbPath = join(a.data, "stillfail.db");
  // A station with nothing to retire or take in: the contexts kept from now on.
  const first = await launch(a.data, a.app, env);
  const contextsKept = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_contexts'").get() !== undefined;
    } finally {
      db.close();
    }
  };
  try {
    await given("the contexts kept", contextsKept, first.err);
  } finally {
    await first.stop();
  }
  // As a retirement cut short left it: the old writers stopped (no trigger), their tables not yet freed.
  const seed = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    seed.exec(`CREATE TABLE usage_detail (session TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (session, bucket)) WITHOUT ROWID;
      CREATE TABLE usage_detail_lookup (session TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE usage_history (scope TEXT NOT NULL, quarter INTEGER NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (scope, quarter)) WITHOUT ROWID;`);
    seed.prepare("INSERT INTO usage_detail VALUES ('a', 1, 2)").run();
    seed.prepare(
      "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('old', ?, 'a', NULL, NULL, NULL, 'cc', 'claude', 'm', 0, 0, 2, 0, 0, 0, 1, 1)",
    ).run(Date.now() - 2000);
  } finally {
    seed.close();
  }
  const tables = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('usage_detail','usage_detail_lookup','usage_history','usage_main_calls','usage_minute','usage_compact')").all() as { name: string }[]).map((r) => r.name);
    } finally {
      db.close();
    }
  };
  const second = await launch(a.data, a.app, env);
  try {
    await given("the interrupted retirement finished", () => tables().length === 0, second.err);
  } finally {
    await second.stop();
  }
  const third = await launch(a.data, a.app, env);
  try {
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      db.prepare(
        "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES ('after-reopen', ?, 'a', NULL, NULL, NULL, 'cc', 'claude', 'm', 0, 0, 5, 0, 0, 0, 1, 1)",
      ).run(Date.now() - 1000);
      assert.deepEqual(tables(), [], "reopening never restores the old statistics");
      assert.deepEqual({ ...(db.prepare("SELECT SUM(calls) AS calls, SUM(input) AS input FROM usage WHERE session = 'a'").get() as object) }, { calls: 2, input: 7 });
    } finally {
      db.close();
    }
  } finally {
    await third.stop();
  }
});
