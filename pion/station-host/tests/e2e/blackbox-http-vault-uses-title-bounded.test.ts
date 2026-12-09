// Black-box HTTP member-door parity tests: vault uses with session title projection & workspace isolation
// (corresponds to station/test/vault-uses-title-bounded.test.ts: GET /vault/uses?vault=plain
// returns real decided usage rows with resolved chatTitle for the same owner email across w1
// and w2 without cross-workspace leakage, and allows viewer read access) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /vault/uses returns workspace-scoped usage list with chatTitle for same owner & allows viewer", { skip, timeout: 60000 }, async () => {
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
    const w1Owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-owner", email: "owner@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-owner", email: "owner@example.com" }));
    assert.ok(w1Owner.helloReply.ok && w1Viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof w1Owner, method: string, path: string, body?: unknown) => {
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

    // Create one chat in w1 and one chat in w2 with distinct titles.
    const s1 = await ask(w1Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Secret Deploy Chat" });
    const s2 = await ask(w2Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Private Vault Chat" });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s2.status, 200, s2.text);
    const k1 = s1.json.key as string;
    const k2 = s2.json.key as string;

    // Seed decided plain-vault usage rows in both w1 and w2 under the SAME owner email (`owner@example.com`).
    const nowSec = Math.floor(Date.now() / 1000);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const w1Body = JSON.stringify({
        ws: "w1", id: "req-w1-1", vault: "plain", owner: "owner@example.com", at: nowSec - 10,
        item: "i_01J00000000000000000000001", session: k1, mode: "env", status: "granted",
      });
      const w2Body = JSON.stringify({
        ws: "w2", id: "req-w2-1", vault: "plain", owner: "owner@example.com", at: nowSec - 5,
        item: "i_01J00000000000000000000002", session: k2, mode: "env", status: "granted",
      });
      db.prepare("INSERT INTO vault_requests(ws, id, session, status, body) VALUES (?, ?, ?, 'granted', ?)").run("w1", "req-w1-1", k1, w1Body);
      db.prepare("INSERT INTO vault_requests(ws, id, session, status, body) VALUES (?, ?, ?, 'granted', ?)").run("w2", "req-w2-1", k2, w2Body);
    } finally {
      db.close();
    }

    // 1. w1 owner sees its own decided plain use with resolved chatTitle and zero w2 leakage.
    const rW1 = await ask(w1Owner, "GET", "/vault/uses?vault=plain");
    assert.equal(rW1.status, 200, rW1.text);
    const uses1 = rW1.json?.uses ?? [];
    assert.equal(uses1.length, 1, rW1.text);
    assert.equal(uses1[0].item, "i_01J00000000000000000000001", rW1.text);
    assert.equal(uses1[0].session, k1, rW1.text);
    assert.equal(uses1[0].chatTitle, "W1 Secret Deploy Chat", rW1.text);
    assert.equal(uses1[0].denied, false, rW1.text);
    assert.ok(!rW1.text.includes("i_01J00000000000000000000002") && !rW1.text.includes("W2 Private Vault Chat"), rW1.text);

    // 2. w2 owner sees strictly its own w2 decided plain use and zero w1 leakage.
    const rW2 = await ask(w2Owner, "GET", "/vault/uses?vault=plain");
    assert.equal(rW2.status, 200, rW2.text);
    const uses2 = rW2.json?.uses ?? [];
    assert.equal(uses2.length, 1, rW2.text);
    assert.equal(uses2[0].item, "i_01J00000000000000000000002", rW2.text);
    assert.equal(uses2[0].session, k2, rW2.text);
    assert.equal(uses2[0].chatTitle, "W2 Private Vault Chat", rW2.text);
    assert.ok(!rW2.text.includes("i_01J00000000000000000000001") && !rW2.text.includes("W1 Secret Deploy Chat"), rW2.text);

    // 3. Read-only viewer in w1 (different email) is permitted GET /vault/uses?vault=plain (200) and sees only its own plain uses (0).
    const rViewer = await ask(w1Viewer, "GET", "/vault/uses?vault=plain");
    assert.equal(rViewer.status, 200, rViewer.text);
    assert.deepEqual(rViewer.json?.uses ?? [], []);

    // 4. Verify bounded indexed SQLite query plan for vault_requests lookup by ws + session.
    const dbPlan = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const plan = dbPlan.prepare("EXPLAIN QUERY PLAN SELECT id, session, status FROM vault_requests WHERE ws = ? AND session = ? LIMIT 50").all("w1", k1) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("SEARCH") || r.detail.includes("INDEX")), `expected indexed vault_requests plan: ${JSON.stringify(plan)}`);
    } finally {
      dbPlan.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
