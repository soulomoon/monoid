// Black-box HTTP member-door parity tests: bounded search pagination & ordering
// (corresponds to station/test/search-bounded.test.ts: GET /search returns bounded pages
// respecting ?limit= and ?kinds=, orders title/recent hits deterministically, rejects empty
// query with 400, and excludes other workspaces' messages) against `stillfail-station-pion`.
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

test("blackbox HTTP: GET /search enforces ?limit= pagination, ?kinds= filtering, 400 empty query & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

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

    const s1 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Alpha Chat" });
    const s2 = await ask(w2, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Beta Chat" });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s2.status, 200, s2.text);
    const tid1 = (s1.json.thread?.id ?? s1.json.threadId) as number;
    const tid2 = (s2.json.thread?.id ?? s2.json.threadId) as number;

    // Seed 12 matching messages in w1 and 1 secret message in w2.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const baseAt = Date.now() - 20_000;
      const m1 = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid1) as { m: number }).m);
      for (let i = 1; i <= 12; i++) {
        db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'w1@example.com', ?, ?)")
          .run(tid1, m1 + i, `10.${i}`, `zxcvneedle item ${i}`, baseAt + i * 100);
      }
      const m2 = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid2) as { m: number }).m);
      db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'w2@example.com', ?, ?)")
        .run(tid2, m2 + 1, "11.1", "zxcvneedle w2secret", baseAt + 9999);
    } finally {
      db.close();
    }

    // 1. Empty query -> 400.
    assert.equal((await ask(w1, "GET", "/search?q=")).status, 400);

    // 2. Bounded limit=3 returns at most 3 message hits ordered newest-first and indicates more=true; never leaks w2secret.
    const rPage = await ask(w1, "GET", "/search?q=zxcvneedle&kinds=message&limit=3");
    assert.equal(rPage.status, 200, rPage.text);
    const groups = rPage.json?.groups ?? rPage.json?.results ?? [];
    const msgGroup = Array.isArray(groups) ? groups.find((g: any) => g.kind === "message") : null;
    assert.ok(msgGroup, `expected message group in search response: ${rPage.text}`);
    assert.equal(msgGroup.hits.length, 3, rPage.text);
    assert.equal(msgGroup.more, true, rPage.text);
    assert.ok(JSON.stringify(msgGroup.hits[0]).includes("item 12"), `expected newest message first: ${JSON.stringify(msgGroup.hits)}`);
    assert.ok(!rPage.text.includes("w2secret"), `w1 search leaked w2 message: ${rPage.text}`);

    // 2b. Unbounded limit=20 returns all 12 hits with more=false.
    const rAll = await ask(w1, "GET", "/search?q=zxcvneedle&kinds=message&limit=20");
    assert.equal(rAll.status, 200, rAll.text);
    const allGroups = rAll.json?.groups ?? rAll.json?.results ?? [];
    const allMsg = Array.isArray(allGroups) ? allGroups.find((g: any) => g.kind === "message") : null;
    assert.ok(allMsg, rAll.text);
    assert.equal(allMsg.hits.length, 12, rAll.text);
    assert.equal(allMsg.more, false, rAll.text);

    // 2c. Verify SQLite covering/indexed query plan on stillfail.db for bounded message scan.
    const dbCheck = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const plan = dbCheck.prepare("EXPLAIN QUERY PLAN SELECT thread, n, text FROM entries WHERE thread = ? ORDER BY n DESC LIMIT 3").all(tid1) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("SEARCH") || r.detail.includes("INDEX")), `expected indexed plan, got ${JSON.stringify(plan)}`);
    } finally {
      dbCheck.close();
    }

    // 3. w2 search sees its own w2secret and zero w1 items.
    const rW2 = await ask(w2, "GET", "/search?q=zxcvneedle&kinds=message&limit=10");
    assert.equal(rW2.status, 200, rW2.text);
    assert.ok(rW2.text.includes("w2secret"), rW2.text);
    assert.ok(!rW2.text.includes("item 12"), `w2 search leaked w1 message: ${rW2.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
