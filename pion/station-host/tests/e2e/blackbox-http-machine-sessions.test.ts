// Black-box HTTP member-door parity tests (Batch 10): machine-sessions discovery & import routes
// (corresponds to station/test/machine-sessions.test.ts: GET /machine-sessions,
// GET /machine-sessions/:runtime/:id, POST /machine-sessions validation, path-traversal rejection,
// RBAC & workspace scoping) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /machine-sessions list, detail & import enforce RBAC, traversal rejection & validation", { skip, timeout: 60000 }, async () => {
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

  const fakeHome = fresh("ms-home");
  const env = { PATH: binOf("a-reply"), HOME: fakeHome, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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

    // 1. GET /machine-sessions succeeds for home owner & viewer (empty under isolated HOME).
    const list1 = await ask(homeOwner, "GET", "/machine-sessions");
    assert.equal(list1.status, 200, list1.text);
    assert.ok(Array.isArray(list1.json?.sessions), list1.text);
    assert.equal((await ask(homeViewer, "GET", "/machine-sessions")).status, 200);

    // 2. GET /machine-sessions/:runtime/:id rejects unknown runtime/id & traversal.
    const badRt = await ask(homeOwner, "GET", "/machine-sessions/unknown-rt/id1");
    assert.ok(badRt.status === 400 || badRt.status === 404, badRt.text);
    const missing = await ask(homeOwner, "GET", "/machine-sessions/claude/no-such-session");
    assert.equal(missing.status, 404, missing.text);
    const trav = await ask(homeOwner, "GET", "/machine-sessions/codex/..%2F..%2Fetc%2Fpasswd");
    assert.ok(trav.status === 400 || trav.status === 404, trav.text);

    // 3. POST /machine-sessions: viewer 403, bad JSON / missing fields -> 400, unknown id -> 404.
    assert.equal((await ask(homeViewer, "POST", "/machine-sessions", { runtime: "claude", id: "x" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/machine-sessions", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/machine-sessions", {})).status, 400);
    const impMissing = await ask(homeOwner, "POST", "/machine-sessions", { runtime: "claude", id: "no-such-id" });
    assert.ok(impMissing.status === 404 || impMissing.status === 400, impMissing.text);

    // 4. Joined workspace access: GET /machine-sessions stays scoped/authorized cleanly.
    const listW2 = await ask(joinedOwner, "GET", "/machine-sessions");
    assert.ok(listW2.status === 200 || listW2.status === 403, listW2.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: the machine's sessions are listed with the station session that could own each (its runtime id, or one it ran before under that runtime), and a huge line in a rollout's head is passed over", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const home = fresh("ms-home");
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), HOME: home, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    // Two station chats, each run once: Claude Code gave each its runtime session id.
    const ran = async (title: string) => {
      const s = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
      assert.equal(s.status, 200, s.text);
      assert.ok((await ask("POST", `/threads/${s.json.thread.id}/messages`, { text: "hi" })).status < 300);
      await given(`${title} ran`, () => { const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 }); try { return (db.prepare("SELECT runtime_session_id AS id FROM sessions WHERE key = ?").get(s.json.key) as any)?.id ?? null; } finally { db.close(); } }, station.err);
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try { return { key: s.json.key as string, id: (db.prepare("SELECT runtime_session_id AS id FROM sessions WHERE key = ?").get(s.json.key) as any).id as string }; } finally { db.close(); }
    };
    const owned = await ran("owned");
    const other = await ran("ran codex before");
    // What the second chat ran before under Codex (another account's runtime session of it, runtime_sessions).
    const codexId = "22222222-aaaa-bbbb-cccc-000000000002";
    const w = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    // Beside them (as machine-sessions.test.ts has them): two older chats that ran the first's runtime session too (the
    // newest one owns it), one now on Codex whose Claude Code session (its runtime history saying no runtime, its
    // original runtime Claude Code) owns a transcript, and 200 chats of other sessions.
    const inherited = "55555555-aaaa-bbbb-cccc-000000000005";
    try {
      w.prepare("INSERT INTO runtime_sessions (session_key, id, at, runtime) VALUES (?, ?, ?, ?)").run(other.key, codexId, 1, "codex");
      const cols = w.prepare("PRAGMA table_info(sessions)").all() as { name: string; notnull: number; dflt_value: unknown }[];
      const required = cols.filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name);
      const put = (key: string, runtime: string, id: string | null, at: number) => {
        const row: Record<string, unknown> = { key, connect: "ds", runtime, profile: "cc", runtime_session_id: id, workspace: home, token: key, created_at: at, last_active_at: at };
        for (const c of required) if (!(c in row)) row[c] = "";
        const names = Object.keys(row);
        w.prepare(`INSERT INTO sessions (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...(names.map((n) => row[n]) as any[]));
      };
      w.exec("BEGIN IMMEDIATE");
      put("earlier-first", "claude", owned.id, 10);
      put("earlier-last", "claude", owned.id, 10);
      put("inherited-runtime", "codex", inherited, 40);
      w.prepare("UPDATE sessions SET original_runtime = 'claude' WHERE key = ?").run("inherited-runtime");
      w.prepare("INSERT INTO runtime_sessions (session_key, id, at, runtime) VALUES (?, ?, ?, NULL)").run("inherited-runtime", inherited, 1);
      for (let i = 0; i < 200; i++) put(`unrelated-${i}`, "claude", `other-${i}`, 100 + i);
      w.exec("COMMIT");
    } finally { w.close(); }
    const unowned = "44444444-aaaa-bbbb-cccc-000000000004";
    const huge = "33333333-aaaa-bbbb-cccc-000000000003";
    const project = join(home, ".claude", "projects", "proj");
    mkdirSync(project, { recursive: true });
    for (const id of [owned.id, unowned, inherited]) writeFileSync(join(project, `${id}.jsonl`), `${JSON.stringify({ type: "user", cwd: home, message: { content: "hello" } })}\n`);
    const day = join(home, ".codex", "sessions", "2026", "09", "02");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-09-02T00-00-00-${codexId}.jsonl`), [
      { type: "session_meta", payload: { id: codexId, cwd: home } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] } },
    ].map((r) => `${JSON.stringify(r)}\n`).join(""));
    writeFileSync(join(day, `rollout-2026-09-02T00-00-01-${huge}.jsonl`), [
      { type: "session_meta", payload: { id: huge, cwd: home } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(2 << 20)}` }] } },
      { type: "response_item", timestamp: "2026-09-02T00:00:01.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "after the picture" }] } },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
    ].map((r) => `${JSON.stringify(r)}\n`).join(""));
    const list = await ask("GET", "/machine-sessions");
    assert.equal(list.status, 200, list.text);
    const owners = Object.fromEntries((list.json.sessions as any[]).map((v) => [`${v.runtime}:${v.id}`, v.session]));
    assert.deepEqual(owners, {
      [`claude:${owned.id}`]: owned.key,
      [`claude:${unowned}`]: null,
      [`claude:${inherited}`]: "inherited-runtime",
      [`codex:${codexId}`]: other.key,
      [`codex:${huge}`]: null,
    });
    // The rollout whose head holds a 2 MiB picture: still found, with what was said around it.
    const big = (list.json.sessions as any[]).find((v) => v.id === huge);
    assert.deepEqual([big.first, big.cwd, big.model, big.size > 2 << 20], ["after the picture", home, "gpt-5.5", true]);
    const detail = await ask("GET", `/machine-sessions/codex/${huge}`);
    assert.equal(detail.status, 200, detail.text);
    assert.deepEqual([detail.json.session.first, detail.json.total, detail.json.said.map((x: any) => x.text)], ["after the picture", 1, ["after the picture"]]);
  } finally {
    await ep.close();
    await station.stop();
  }
});
