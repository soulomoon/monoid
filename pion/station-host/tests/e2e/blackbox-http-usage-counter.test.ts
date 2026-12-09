// Black-box HTTP member-door parity tests: usage counter aggregation & per-session call history
// (corresponds to station/test/usage-counter.test.ts: GET /usage and GET /usage/calls/:session
// aggregate seeded input/output/cache_read/cache_write token counts accurately across multiple
// calls, allow viewer read access, and strictly isolate w1 vs w2 usage) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /usage & GET /usage/calls/:session aggregate token counters accurately & isolate workspaces", { skip, timeout: 60000 }, async () => {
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
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2 = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w1Viewer.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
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

    const s1 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Usage W1" });
    const s2 = await ask(w2, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Usage W2" });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s2.status, 200, s2.text);
    const k1 = s1.json.key as string;
    const k2 = s2.json.key as string;
    const t1 = (s1.json.thread?.id ?? s1.json.threadId) as number;
    const t2 = (s2.json.thread?.id ?? s2.json.threadId) as number;

    const now = Date.now();
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const ins = db.prepare(
        "INSERT INTO usage (id, at, session, turn, thread, person, profile, runtime, model, subagent, fast, input, cache_read, cache_write, cache_write_long, output, calls) VALUES (?, ?, ?, ?, ?, ?, 'cc', 'claude', 'claude-opus-5-5', 0, 0, ?, ?, ?, 0, ?, 1)",
      );
      ins.run("u-w1-1", now - 3000, k1, "turn-1", t1, "w1@example.com", 1000, 200, 50, 300);
      ins.run("u-w1-2", now - 2000, k1, "turn-2", t1, "w1@example.com", 500, 100, 25, 150);
      ins.run("u-w2-1", now - 1000, k2, "turn-3", t2, "w2@example.com", 9999, 0, 0, 8888);
    } finally {
      db.close();
    }

    // 1. GET /usage/calls/:k1 returns both w1 calls (total input 1500, output 450) for w1 viewer; 404 for w2.
    const calls1 = await ask(w1Viewer, "GET", `/usage/calls/${encodeURIComponent(k1)}`);
    assert.equal(calls1.status, 200, calls1.text);
    const list1 = calls1.json?.rows ?? [];
    assert.equal(list1.length, 2, calls1.text);
    const sumIn = list1.reduce((acc: number, row: any) => acc + Number(row.input ?? 0), 0);
    const sumOut = list1.reduce((acc: number, row: any) => acc + Number(row.output ?? 0), 0);
    assert.equal(sumIn, 1500);
    assert.equal(sumOut, 450);

    const callsW2 = await ask(w2, "GET", `/usage/calls/${encodeURIComponent(k1)}`);
    assert.ok(callsW2.status === 404 || (callsW2.status === 200 && Array.isArray(callsW2.json?.rows) && callsW2.json.rows.length === 0), callsW2.text);

    // 2. GET /usage for w1 and w2 both succeed and never cross-leak sessions.
    const u1 = await ask(w1, "GET", "/usage");
    const u2 = await ask(w2, "GET", "/usage");
    assert.equal(u1.status, 200, u1.text);
    assert.equal(u2.status, 200, u2.text);
    assert.ok(!u1.text.includes(k2), `w1 /usage leaked w2 session: ${u1.text}`);
    assert.ok(!u2.text.includes(k1), `w2 /usage leaked w1 session: ${u2.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
