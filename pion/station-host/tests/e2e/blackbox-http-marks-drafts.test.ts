// Black-box HTTP member-door parity tests (Batch 2A): marks (optionId close-card & RBAC),
// conversation-list-marks (pin normalization, legacy fold, rename via non-anchor),
// board-drafts (GET/PUT /board/drafts, POST/GET /board/files, POST /board/stage),
// and progress-prefs (GET/PUT /progress & progress_prefs_by_email index).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  const joined = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "user-ana", email: "ana@example.com" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, member, viewer, joined, ask, close };
}

test("blackbox HTTP: marks close-card optionId-first, legacy fallback, and mcpServer manager RBAC", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Card marks" });
    assert.equal(created.status, 200, created.text);
    const tid = created.json.thread.id as number;
    const key = created.json.key as string;

    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000;");
    const postCard = (ts: string, withIds: boolean, withMcp = false) => {
      const card: Record<string, unknown> = {
        type: "options",
        options: [
          { ...(withIds ? { id: "confirm" } : {}), label: "批准并应用", action: "close", recommended: true },
          { ...(withIds ? { id: "decline" } : {}), label: "拒绝", action: "close" },
        ],
      };
      if (withMcp) card.mcpServer = { ask: "mcp_1", action: "upsert", name: "docs" };
      const row = db.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS next FROM entries WHERE thread = ?").get(tid) as { next: number };
      db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, card, at) VALUES (?, ?, 'message', ?, 'agent', ?, '批准吗？', ?, ?)").run(
        tid, row.next, ts, key, JSON.stringify(card), Date.now(),
      );
      return row.next;
    };
    const kept = (n: number) => (db.prepare("SELECT option FROM card_choices WHERE thread = ? AND n = ?").get(tid, n) as { option?: string } | undefined)?.option ?? null;

    // Non-manager member cannot close an mcpServer card -> 403.
    const nMcp = postCard("100.0", true, true);
    assert.equal((await s.ask(s.member, "PUT", `/threads/${tid}/closed-card`, { n: nMcp, option: "Approve and apply", optionId: "confirm" })).status, 403);

    const n1 = postCard("100.1", true);
    // Neither label nor optionId -> 400.
    assert.equal((await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n1 })).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n1, option: " ", optionId: " " })).status, 400);
    // Wrong optionId closes nothing -> 409.
    assert.equal((await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n1, option: "批准并应用", optionId: "nope" })).status, 409);
    // Valid optionId wins over label and keeps card's own label.
    const r1 = await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n1, option: "批准并应用", optionId: "decline " });
    assert.equal(r1.status, 200, r1.text);
    assert.equal(kept(n1), "拒绝");

    // Translated label closed by optionId keeps card's own label.
    const n2 = postCard("100.2", true);
    const r2 = await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n2, option: "Approve and apply", optionId: "confirm" });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(kept(n2), "批准并应用");

    // optionId alone (no option label) succeeds.
    const n2b = postCard("100.25", true);
    const r2b = await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n2b, optionId: "confirm" });
    assert.equal(r2b.status, 200, r2b.text);
    assert.equal(kept(n2b), "批准并应用");

    // Legacy card without ids: label decides; translated label fails 409, card's own label succeeds.
    const n3 = postCard("100.3", false);
    assert.equal((await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n3, option: "Approve and apply", optionId: "confirm" })).status, 409);
    const r3 = await s.ask(s.owner, "PUT", `/threads/${tid}/closed-card`, { n: n3, option: " 拒绝 ", optionId: "confirm" });
    assert.equal(r3.status, 200, r3.text);
    assert.equal(kept(n3), "拒绝");
    db.close();
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: conversation-list-marks (pin normalization, legacy non-anchor pin fold, unpin all, rename via non-anchor)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000;");
    const slackId = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('slack:T1', 'C1', '200.1', 'T', 'U1', 1000)").run().lastInsertRowid);
    db.prepare("INSERT INTO sessions(key, connect, scope, title, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('b1:C1:200.1', 'b1', 'thread', NULL, 'claude', 'p', '/w/1', 't1', 1000, 1000, 'w1')").run();
    db.prepare("INSERT INTO sessions(key, connect, scope, title, runtime, profile, workspace, token, created_at, last_active_at, ws, conv) VALUES ('b2:C1:200.1', 'b2', 'thread', NULL, 'claude', 'p', '/w/2', 't2', 2000, 2000, 'w1', 'b1:C1:200.1')").run();
    db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?, 'b1:C1:200.1', 'b1', 1000), (?, 'b2:C1:200.1', 'b2', 2000)").run(slackId, slackId);
    const homeTid = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at, home) VALUES ('chat', 'CHAT', '200.9', 'T', 'lin@example.com', 2000, 'b1:C1:200.1')").run().lastInsertRowid);
    db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?, 'b1:C1:200.1', 'chat', 2000)").run(homeTid);

    // Pin via non-anchor writes to anchor.
    const pin = await s.ask(s.owner, "PUT", `/sessions/${encodeURIComponent("b2:C1:200.1")}/pin`);
    assert.equal(pin.status, 200, pin.text);
    assert.equal(pin.json.session, "b1:C1:200.1");
    assert.equal(pin.json.pinned, true);

    // Legacy non-anchor pin folded onto anchor in GET /chats.
    db.prepare("DELETE FROM pins").run();
    db.prepare("INSERT INTO pins(viewer, session, at) VALUES ('lin@example.com', 'b2:C1:200.1', 1234)").run();
    const chats = await s.ask(s.owner, "GET", "/chats");
    assert.equal(chats.status, 200, chats.text);
    const row = (chats.json as any[]).find((x) => x.id === "b1:C1:200.1");
    assert.equal(row?.pinned, 1234, JSON.stringify(row));

    // Unpin via anchor clears legacy non-anchor pin too.
    const unpin = await s.ask(s.owner, "DELETE", `/sessions/${encodeURIComponent("b1:C1:200.1")}/pin`);
    assert.equal(unpin.status, 200, unpin.text);
    const chatsAfter = await s.ask(s.owner, "GET", "/chats");
    const rowAfter = (chatsAfter.json as any[]).find((x) => x.id === "b1:C1:200.1");
    assert.equal(rowAfter?.pinned, null, JSON.stringify(rowAfter));

    // Rename via non-anchor updates anchor session title and home chat title.
    const ren = await s.ask(s.owner, "POST", `/sessions/${encodeURIComponent("b2:C1:200.1")}/title`, { title: "Renamed Conv" });
    assert.equal(ren.status, 200, ren.text);
    const sRow = db.prepare("SELECT title FROM sessions WHERE key = 'b1:C1:200.1'").get() as { title: string };
    const tRow = db.prepare("SELECT title FROM threads WHERE id = ?").get(homeTid) as { title: string };
    assert.equal(sRow.title, "Renamed Conv");
    assert.equal(tRow.title, "Renamed Conv");
    db.close();
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: board-drafts (drafts merge/isolation, POST/GET /board/files, POST /board/stage, file pruning)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const upload = (name: string, bytes: string) => {
      mkdirSync(join(s.a.data, "uploads"), { recursive: true });
      const p = join(s.a.data, "uploads", `2026-11-18T00-00-00-abcdef-${name}`);
      writeFileSync(p, bytes);
      return p;
    };
    const draft = (n: number, extra: Record<string, unknown> = {}) => ({
      id: `new:board-${n}`, owner: "user-lin", rev: 1, at: n, updatedAt: n,
      title: `task ${n}`, station: "w1/sa", stationName: "A", files: [], ...extra,
    });

    assert.deepEqual((await s.ask(s.owner, "GET", "/board/drafts")).json, { drafts: [], files: [] });
    const put = await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [draft(1, { files: [{ id: "f1", name: "shot.png", size: 3 }] })] });
    assert.equal(put.status, 200, put.text);
    // Other viewer sees empty and cannot write owner's draft.
    assert.deepEqual((await s.ask(s.member, "GET", "/board/drafts")).json, { drafts: [], files: [] });
    assert.equal((await s.ask(s.member, "PUT", "/board/drafts", { drafts: [draft(2)] })).status, 400);

    // POST /board/files: bad file id, outside uploads, and other viewer rejected 400; valid upload moved.
    const upPath = upload("shot.png", "png");
    assert.equal((await s.ask(s.owner, "POST", "/board/files", { draft: "new:board-1", file: "f9", path: upPath })).status, 400);
    assert.equal((await s.ask(s.owner, "POST", "/board/files", { draft: "new:board-1", file: "f1", path: join(s.a.data, "stillfail.db") })).status, 400);
    assert.equal((await s.ask(s.member, "POST", "/board/files", { draft: "new:board-1", file: "f1", path: upPath })).status, 400);
    const kept = await s.ask(s.owner, "POST", "/board/files", { draft: "new:board-1", file: "f1", path: upPath });
    assert.equal(kept.status, 200, kept.text);
    assert.deepEqual(kept.json, { files: ["f1"] });
    assert.deepEqual(readdirSync(join(s.a.data, "uploads")), []);

    // GET /board/files returns bytes to owner, 404 to other viewer.
    const got = await s.ask(s.owner, "GET", "/board/files?draft=new%3Aboard-1&file=f1");
    assert.equal(got.status, 200, got.text);
    assert.equal(got.text, "png");
    assert.equal((await s.ask(s.member, "GET", "/board/files?draft=new%3Aboard-1&file=f1")).status, 404);

    // Mark draft gone -> file still stageable via POST /board/stage.
    assert.equal((await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [{ id: "new:board-1", owner: "user-lin", rev: 2, gone: true, updatedAt: Date.now() }] })).status, 200);
    assert.deepEqual((await s.ask(s.owner, "GET", "/board/drafts")).json.files, []);
    const staged = await s.ask(s.owner, "POST", "/board/stage", { draft: "new:board-1", file: "f1", name: "shot.png" });
    assert.equal(staged.status, 200, staged.text);
    assert.equal(staged.json.name, "shot.png");
    assert.equal(staged.json.size, 3);
    assert.equal(readdirSync(join(s.a.data, "uploads")).length, 1);

    // Dropping a file from a live draft prunes it.
    assert.equal((await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [draft(3, { files: [{ id: "a1", name: "a.png", size: 1 }, { id: "a2", name: "b.png", size: 1 }] })] })).status, 200);
    assert.equal((await s.ask(s.owner, "POST", "/board/files", { draft: "new:board-3", file: "a1", path: upload("a.png", "a") })).status, 200);
    assert.equal((await s.ask(s.owner, "POST", "/board/files", { draft: "new:board-3", file: "a2", path: upload("b.png", "b") })).status, 200);
    assert.equal((await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [draft(3, { rev: 2, files: [{ id: "a2", name: "b.png", size: 1 }] })] })).status, 200);
    assert.deepEqual((await s.ask(s.owner, "GET", "/board/drafts")).json.files, ["a2"]);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: progress-prefs (GET/PUT /progress rev resolution, isolation, validation, index plan)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const pref = (minutes: number, strength: string, rev = 1) => ({ minutes, strength, rev, at: 10 * rev });
    assert.deepEqual((await s.ask(s.owner, "GET", "/progress")).json, { progress: null });
    const p2 = await s.ask(s.owner, "PUT", "/progress", { progress: pref(30, "remind", 2) });
    assert.equal(p2.status, 200, p2.text);
    assert.deepEqual(p2.json, { progress: pref(30, "remind", 2) });
    // Older rev does not overwrite and returns the newer.
    const p1 = await s.ask(s.owner, "PUT", "/progress", { progress: pref(5, "require", 1) });
    assert.equal(p1.status, 200, p1.text);
    assert.deepEqual(p1.json, { progress: pref(30, "remind", 2) });
    // Isolation across viewer and workspace.
    assert.deepEqual((await s.ask(s.member, "GET", "/progress")).json, { progress: null });
    assert.deepEqual((await s.ask(s.joined, "GET", "/progress")).json, { progress: null });
    // Invalid payloads rejected 400.
    for (const bad of [null, pref(0, "require"), pref(2000, "require"), pref(10, "loud"), { ...pref(10, "require"), rev: 0 }]) {
      assert.equal((await s.ask(s.owner, "PUT", "/progress", { progress: bad })).status, 400, `bad=${JSON.stringify(bad)}`);
    }
    // Verify SQLite uses progress_prefs_by_email index.
    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT json FROM progress_prefs WHERE ws = ?1 AND email = ?2 LIMIT 2").all("w1", "lin@example.com") as any[]).map((x) => x.detail).join("\n");
    assert.ok(plan.includes("progress_prefs_by_email"), plan);
    db.close();

    // Inbox state (GET/PUT /inbox-state): LWW merge, 400/413 validation, member & workspace isolation.
    assert.deepEqual((await s.ask(s.owner, "GET", "/inbox-state")).json, { state: null });
    assert.equal((await s.ask(s.owner, "PUT", "/inbox-state", { state: { v: 2, dismissed: {}, snoozed: {} } })).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", "/inbox-state", "x".repeat(65_537))).status, 413);
    const future = Date.now() + 3_600_000;
    const is1 = await s.ask(s.owner, "PUT", "/inbox-state", {
      state: { v: 1, dismissed: { "connect:st/1@e1": { at: 100 } }, snoozed: { "chat:st/1": { until: future, at: 100, wakeSeq: 2 } } },
    });
    assert.equal(is1.status, 200, is1.text);
    assert.equal(is1.json.state.dismissed["connect:st/1@e1"].at, 100);
    assert.equal(is1.json.state.snoozed["chat:st/1"].until, future);
    // Isolation across member and workspace.
    assert.deepEqual((await s.ask(s.member, "GET", "/inbox-state")).json, { state: null });
    assert.deepEqual((await s.ask(s.joined, "GET", "/inbox-state")).json, { state: null });
    // LWW merge: newer deleted tombstone wins over older dismiss while preserving existing snooze.
    const is2 = await s.ask(s.owner, "PUT", "/inbox-state", {
      state: { v: 1, dismissed: { "connect:st/1@e1": { at: 200, deleted: true } }, snoozed: {} },
    });
    assert.equal(is2.status, 200, is2.text);
    assert.deepEqual(is2.json.state.dismissed["connect:st/1@e1"], { at: 200, deleted: true });
    assert.equal(is2.json.state.snoozed["chat:st/1"].until, future);
  } finally {
    await s.close();
  }
});
