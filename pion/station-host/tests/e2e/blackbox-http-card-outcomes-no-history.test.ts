// Black-box HTTP member-door parity tests: card outcomes without turn history
// (corresponds to station/test/card-outcomes-no-history.test.ts: GET /usage and
// GET /threads/:id/entries handle sessions with card entries/marks and zero turn rows
// without crashing or miscounting, while maintaining workspace isolation) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /usage & /threads/:id/entries handle card entries with zero turn history cleanly", { skip, timeout: 60000 }, async () => {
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

    const created = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "No-History Card Chat" });
    assert.equal(created.status, 200, created.text);
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;
    const skey = created.json.key as string;

    // Seed a card entry and a follow-up person reply with ZERO rows in `turns` or `usage`.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const now = Date.now();
      const m = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number }).m);
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at, card) VALUES (?, ?, 'message', ?, 'agent', 'claude', ?, ?, ?)")
        .run(tid, m + 1, "2.1", "Proceed?", now - 2000, JSON.stringify({ type: "options", assignee: "o@example.com", options: [{ id: "yes", label: "Yes", action: "reply" }] }));
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'o@example.com', ?, ?)")
        .run(tid, m + 2, "2.2", "Yes", now - 1000);
    } finally {
      db.close();
    }

    const ent = await ask("GET", `/threads/${tid}/entries`);
    assert.equal(ent.status, 200, ent.text);
    assert.ok(ent.json.entries.some((e: any) => e.text === "Proceed?"));
    assert.ok(ent.json.entries.some((e: any) => e.text === "Yes"));

    const usage = await ask("GET", "/usage");
    assert.equal(usage.status, 200, usage.text);
    assert.equal(typeof usage.json, "object");

    const calls = await ask("GET", `/usage/calls/${encodeURIComponent(skey)}`);
    assert.equal(calls.status, 200, calls.text);
    assert.ok(Array.isArray(calls.json?.rows), calls.text);
    assert.equal(calls.json.rows.length, 0);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
