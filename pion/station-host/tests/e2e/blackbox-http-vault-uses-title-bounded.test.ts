// Black-box HTTP member-door parity tests: vault uses with session title projection & workspace isolation
// (corresponds to station/test/vault-uses-title-bounded.test.ts: GET /vault/uses?vault=plain
// returns real decided usage rows with resolved chatTitle for the same owner email across w1
// and w2 without cross-workspace leakage, and allows viewer read access) against `stillfail-station-pion`. The rest
// keeps sessions, chats, deliveries and uses in the station's store as Slack chats leave them and reads the page a
// member's device reads: the title each use shows (its latest chat's, its own chat's, its session's, none for a session
// gone), however many old chats a session was in.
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

test("blackbox HTTP: GET /vault/uses names each use by its session's latest chat, however many old chats it was in; its own chat's name; its title where the latest-chat index is not this one's; none for a session gone", { skip, timeout: 90000 }, async () => {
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
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-p", email: "p@example.test" }));
    assert.ok(owner.helloReply.ok);
    const uses = async () => {
      const r = await adminRaw(owner.conn, "GET", "/vault/uses?vault=plain", { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      assert.equal(r.status, 200, text);
      return JSON.parse(text).uses as { id?: string; item: string; session: string; chatTitle: string | null }[];
    };
    // Its own chat: a chat made at the member door.
    const own = await adminRaw(owner.conn, "POST", "/sessions", { "content-type": "application/json", "stillfail-lang": "en" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Own chat" })));
    assert.equal(own.status, 200, own.body.toString());
    const ownKey = JSON.parse(own.body.toString()).key as string;

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const now = Date.now();
    let req = 0;
    const use = (session: string, item: string) => {
      const id = `r-${++req}`;
      db.prepare("INSERT INTO vault_requests(ws,id,session,status,body) VALUES('w1',?,?,'granted',?)").run(id, session,
        JSON.stringify({ ws: "w1", id, vault: "plain", owner: "p@example.test", at: Math.floor(now / 1000) - 100 + req, item, session, mode: "env", status: "granted" }));
    };
    /// A Slack session (no chat of its own) in a first chat and `older` older ones, the first delivered to it, then the
    /// first of the older ones after.
    const slackSession = (key: string, older: number) => {
      db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws,title) VALUES(?,'slack','thread','claude','cc',?,?,1,1,'w1',?)").run(key, `/w/${key}`, `tok-${key}`, `${key} title`);
      const thread = (ts: string) => {
        db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES('slack','C',?,?,1)").run(`${key}-${ts}`, ts);
        const id = Number((db.prepare("SELECT id FROM threads WHERE thread_ts = ?").get(`${key}-${ts}`) as { id: number }).id);
        db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'slack',1)").run(id, key);
        return id;
      };
      const first = thread("first");
      db.prepare("INSERT INTO deliveries(thread,n,session,delivered_at) VALUES(?,1,?,1)").run(first, key);
      db.exec("BEGIN");
      let later = first;
      for (let n = 0; n < older; n++) {
        const id = thread(`old-${n}`);
        if (n === 0) later = id;
      }
      db.exec("COMMIT");
      db.prepare("INSERT INTO deliveries(thread,n,session,delivered_at) VALUES(?,1,?,2)").run(later, key);
    };
    try {
      slackSession("s40", 40);
      slackSession("s400", 400);
      use("s40", "item-40");
      use("s400", "item-400");
      use("s400", "item-400-again");
      use("gone-session", "item-gone");
      use(ownKey, "item-own-1");
      use(ownKey, "item-own-2");
    } finally {
      db.close();
    }

    const t0 = Date.now();
    const rows = await uses();
    const took = Date.now() - t0;
    const titleOf = (item: string) => rows.find((r) => r.item === item)?.chatTitle;
    assert.equal(rows.length, 6, JSON.stringify(rows));
    assert.equal(titleOf("item-40"), "old-0", "40 older chats: the latest delivered names it");
    assert.equal(titleOf("item-400"), "old-0", "400 older chats: the latest delivered names it");
    assert.equal(titleOf("item-400-again"), "old-0", "repeated uses of one chat read alike");
    assert.equal(titleOf("item-gone"), null, "a session gone: no title, the page not held");
    assert.equal(titleOf("item-own-1"), "Own chat");
    assert.equal(titleOf("item-own-2"), "Own chat");
    assert.ok(took < 10_000, `the page took ${took} ms`);

    // A latest-chat index of another version: the session's own title, nothing prepared.
    const s2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      s2.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws,title) VALUES('sv','slack','thread','claude','cc','/w/sv','tok-sv',1,1,'w1','Session title')").run();
      for (const ts of ["a", "b"]) {
        s2.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES('slack','C',?,?,1)").run(`sv-${ts}`, `sv chat ${ts}`);
        const id = Number((s2.prepare("SELECT id FROM threads WHERE thread_ts = ?").get(`sv-${ts}`) as { id: number }).id);
        s2.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'sv','slack',1)").run(id);
      }
      s2.prepare("INSERT INTO vault_requests(ws,id,session,status,body) VALUES('w1','r-sv','sv','granted',?)").run(JSON.stringify({ ws: "w1", id: "r-sv", vault: "plain", owner: "p@example.test", at: Math.floor(now / 1000), item: "item-sv", session: "sv", mode: "env", status: "granted" }));
      s2.exec("UPDATE latest_thread_meta SET version = 2 WHERE id = 1");
    } finally {
      s2.close();
    }
    const after = await uses();
    assert.equal(after.find((r) => r.item === "item-sv")?.chatTitle, "Session title");
  } finally {
    await ep.close();
    await station.stop();
  }
});
