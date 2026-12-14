// Black-box HTTP member-door parity tests for core routes (idempotency, chat/session marks,
// preview proxy, board drafts, memory read/edit) against the compiled `stillfail-station-pion` binary.
// Full coverage: station/test/once.test.ts, station/test/memory-reader.test.ts
// Partial HTTP route coverage: marks, preview-route (local HTTP), board-drafts, memory-edit.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

async function bootStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  mkdirSync(join(a.data, "agent", "skills", "release"), { recursive: true });
  mkdirSync(join(a.data, "agent", "workspaces", "w2"), { recursive: true });
  writeFileSync(join(a.data, "agent", "MEMORY.md"), "- old line\n");
  writeFileSync(join(a.data, "agent", "workspaces", "w2", "MEMORY.md"), "joined only\n");
  writeFileSync(join(a.data, "agent", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: how\n---\n\nbody\n");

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

  const ask = async (
    c: typeof owner,
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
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

test("blackbox HTTP: once (Idempotency-Key concurrent/sequential replay, viewer scoping, 404 kept)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Idem chat" });
    assert.equal(created.status, 200, created.text);
    const key = encodeURIComponent(created.json.key as string);

    const [a, b] = await Promise.all([
      s.ask(s.member, "PUT", `/sessions/${key}/pin`, undefined, { "idempotency-key": "k1" }),
      s.ask(s.member, "PUT", `/sessions/${key}/pin`, undefined, { "idempotency-key": "k1" }),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.text, b.text);
    assert.equal(a.headers["stillfail-idempotent"], "1");
    const c = await s.ask(s.member, "PUT", `/sessions/${key}/pin`, undefined, { "idempotency-key": "k1" });
    assert.equal(c.status, 200);
    assert.equal(c.text, a.text);

    // Different key and different viewer execute independently.
    assert.equal((await s.ask(s.member, "PUT", `/sessions/${key}/pin`, undefined, { "idempotency-key": "k2" })).status, 200);
    assert.equal((await s.ask(s.owner, "PUT", `/sessions/${key}/pin`, undefined, { "idempotency-key": "k1" })).status, 200);

    // 4xx refusal is kept and replayed.
    const no1 = await s.ask(s.member, "PUT", "/sessions/nope/pin", undefined, { "idempotency-key": "k3" });
    const no2 = await s.ask(s.member, "PUT", "/sessions/nope/pin", undefined, { "idempotency-key": "k3" });
    assert.equal(no1.status, 404);
    assert.equal(no2.status, 404);
    assert.equal(no1.text, no2.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: marks (read, title, keep, hidden, muted, dismissed, closed-card, session pin/title/widget-state)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Marks chat" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const encKey = encodeURIComponent(key);
    const thread = created.json.thread.id as number;

    // Seed entries including an options card with action: "close".
    let cardN = 0;
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
      const maxN = (db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = ?").get(thread) as any).n as number;
      db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'person', 'kai@example.com', 'hi', ?)").run(thread, maxN + 1, `ts-${maxN + 1}`, Date.now());
      db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, ?, 'message', 'agent', ?, 'which one?', ?)").run(thread, maxN + 2, `ts-${maxN + 2}`, key, Date.now());
      cardN = maxN + 3;
      const cardJson = JSON.stringify({ type: "options", options: [{ label: "no", action: "close" }] });
      db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, card, at) VALUES (?, ?, ?, 'message', 'agent', ?, 'deploy?', ?, ?)").run(thread, cardN, `ts-${cardN}`, key, cardJson, Date.now());
      db.close();
    }

    // Read positions: monotonic, non-int 400, invalid JSON 400, unknown thread 404.
    assert.deepEqual((await s.ask(s.member, "PUT", `/threads/${thread}/read`, { n: 1 })).json, { viewer: "kai@example.com", thread, n: 1 });
    assert.deepEqual((await s.ask(s.member, "PUT", `/threads/${thread}/read`, { n: 0 })).json, { viewer: "kai@example.com", thread, n: 1 });
    assert.equal((await s.ask(s.member, "PUT", `/threads/${thread}/read`, { n: 1.5 })).status, 400);
    assert.equal((await s.ask(s.member, "PUT", `/threads/${thread}/read`, "{")).status, 400);
    assert.equal((await s.ask(s.member, "PUT", "/threads/999999/read", { n: 1 })).status, 404);

    // Hidden & muted: personal marks, allowed for read-only viewer too.
    assert.equal((await s.ask(s.viewer, "PUT", `/threads/${thread}/hidden`, { hidden: "yes" })).status, 400);
    assert.deepEqual((await s.ask(s.viewer, "PUT", `/threads/${thread}/hidden`, { hidden: true })).json, { hidden: true });
    assert.deepEqual((await s.ask(s.viewer, "PUT", `/threads/${thread}/hidden`, { hidden: false })).json, { hidden: false });
    assert.deepEqual((await s.ask(s.viewer, "PUT", `/threads/${thread}/muted`, { muted: true })).json, { muted: true });
    assert.deepEqual((await s.ask(s.viewer, "PUT", `/threads/${thread}/muted`, { muted: false })).json, { muted: false });

    // Close card with matching option label.
    assert.equal((await s.ask(s.member, "PUT", `/threads/${thread}/closed-card`, { n: cardN })).status, 400);
    const closed = await s.ask(s.member, "PUT", `/threads/${thread}/closed-card`, { n: cardN, option: " no " });
    assert.equal(closed.status, 200, closed.text);
    assert.deepEqual(closed.json, { closedCard: { thread, n: cardN } });

    // Session title 80-char truncation, pin/unpin, widget-state 16KB cap.
    assert.deepEqual((await s.ask(s.member, "POST", `/sessions/${encKey}/title`, { title: "x".repeat(100) })).json, { ok: true });
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      assert.equal((db.prepare("SELECT title FROM sessions WHERE key = ?").get(key) as any).title, "x".repeat(80));
      db.close();
    }
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/title", {})).status, 404);
    assert.deepEqual((await s.ask(s.member, "PUT", `/sessions/${encKey}/pin`)).json, { session: key, pinned: true });
    assert.deepEqual((await s.ask(s.member, "DELETE", `/sessions/${encKey}/pin`)).json, { session: key, pinned: false });
    assert.equal((await s.ask(s.member, "PUT", `/sessions/${encKey}/widget-state`, { state: {} })).status, 400);
    assert.equal((await s.ask(s.member, "PUT", `/sessions/${encKey}/widget-state`, { path: "w.html", state: { modelContent: { a: 1 } } })).status, 200);
    assert.equal((await s.ask(s.member, "PUT", `/sessions/${encKey}/widget-state`, { path: "w.html", state: "x".repeat(17000) })).status, 400);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: preview-route (local HTTP POST /preview/:port/... preserves method, query, body, multi Set-Cookie)", { skip, timeout: 60000 }, async () => {
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => res.writeHead(201, { "set-cookie": ["a=1", "b=2"], "x-seen": `${req.method} ${req.url} ${body}` }).end("hello"));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => service.once("listening", r));
  const svcPort = (service.address() as AddressInfo).port;
  const s = await bootStation();
  try {
    const mcp = readJson(join(s.a.data, "run", "mcp.json"));
    const mcpPort = mcp?.port as number;
    assert.ok(typeof mcpPort === "number" && mcpPort > 0, `expected local mcp port, got ${JSON.stringify(mcp)}`);
    const resp = await fetch(`http://127.0.0.1:${mcpPort}/preview/${svcPort}/api/x?q=1`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hi",
    });
    assert.equal(resp.status, 201);
    assert.equal(resp.headers.get("x-seen"), "POST /api/x?q=1 hi");
    assert.equal(await resp.text(), "hello");
    const cookies = resp.headers.getSetCookie();
    assert.deepEqual(cookies, ["a=1", "b=2"]);
  } finally {
    await s.close();
    service.close();
  }
});

test("blackbox HTTP: board-drafts (GET/PUT /board/drafts, multi-member isolation, deletion wins rev)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const empty = await s.ask(s.owner, "GET", "/board/drafts");
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.json, { drafts: [], files: [] });
    const d1 = { id: "new:board-1", owner: "user-lin", rev: 1, at: 1000, updatedAt: 1000, title: "Task 1", station: "w1/a", stationName: "a", files: [] };
    const d2 = { id: "new:board-2", owner: "user-lin", rev: 1, at: 1001, updatedAt: 1001, title: "Task 2", station: "w1/a", stationName: "a", files: [] };
    const put = await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [d1, d2] });
    assert.equal(put.status, 200, put.text);
    assert.deepEqual(put.json.drafts.map((d: any) => d.id), ["new:board-1", "new:board-2"]);
    // Per-viewer isolation & foreign owner refused
    assert.deepEqual((await s.ask(s.member, "GET", "/board/drafts")).json, { drafts: [], files: [] });
    assert.equal((await s.ask(s.member, "PUT", "/board/drafts", { drafts: [d1] })).status, 400);
    // Deletion tombstone wins and rejects stale copy
    await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [{ id: "new:board-2", owner: "user-lin", rev: 2, gone: true, updatedAt: 2000 }] });
    await s.ask(s.owner, "PUT", "/board/drafts", { drafts: [d2] });
    const after = (await s.ask(s.owner, "GET", "/board/drafts")).json.drafts;
    assert.equal(after.find((d: any) => d.id === "new:board-2").gone, true);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: a team skill's life (POST/DELETE /memory, PUT resolveConflict, viewer 403, coded refusals)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const skills = join(s.a.data, "agent", "skills");
    const text = "---\nname: deploy-checklist\ndescription: how we ship\n---\n\n- tag\n";
    // A read-only member is refused before anything is made.
    assert.equal((await s.ask(s.viewer, "POST", "/memory", { name: "deploy-checklist", text })).status, 403);
    const made = await s.ask(s.owner, "POST", "/memory", { name: "deploy-checklist", text });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(made.json, { ok: true, path: "skills/deploy-checklist/SKILL.md", hash: sha(text), size: Buffer.byteLength(text) });
    assert.equal(statSync(join(skills, "deploy-checklist", "SKILL.md")).mode & 0o777, 0o644);
    const again = await s.ask(s.owner, "POST", "/memory", { name: "Deploy-Checklist", text });
    assert.equal(again.status, 409, again.text);
    assert.deepEqual(again.json, { error: "a skill of that name is there already", errorCode: { key: "station.refused.memory.exists" } });
    assert.deepEqual((await s.ask(s.owner, "POST", "/memory", { name: "stillfail-chats", text })).json, { error: "not a name of a skill a person makes" });
    const listed = await s.ask(s.owner, "GET", "/memory");
    assert.equal("conflicts" in listed.json.skills.find((k: any) => k.name === "deploy-checklist"), false);

    // A copy kept beside it: GET /memory says it; taken in with the version read, the copy goes with it.
    writeFileSync(join(skills, "deploy-checklist", "SKILL.conflict-laptop-studio.md"), "theirs\n");
    const seen = await s.ask(s.owner, "GET", "/memory");
    assert.deepEqual(seen.json.skills.find((k: any) => k.name === "deploy-checklist").conflicts, [{ name: "SKILL.conflict-laptop-studio.md", text: "theirs\n" }]);
    const copy = "skills/deploy-checklist/SKILL.conflict-laptop-studio.md";
    const stale = await s.ask(s.owner, "PUT", "/memory", { path: "skills/deploy-checklist/SKILL.md", text: "theirs\n", baseHash: sha("x"), resolveConflict: copy });
    assert.equal(stale.status, 409, stale.text);
    assert.equal(readFileSync(join(skills, "deploy-checklist", "SKILL.conflict-laptop-studio.md"), "utf8"), "theirs\n");
    const taken = await s.ask(s.owner, "PUT", "/memory", { path: "skills/deploy-checklist/SKILL.md", text: "theirs\n", baseHash: sha(text), resolveConflict: copy });
    assert.equal(taken.status, 200, taken.text);
    assert.equal(readFileSync(join(skills, "deploy-checklist", "SKILL.md"), "utf8"), "theirs\n");
    assert.throws(() => statSync(join(skills, "deploy-checklist", "SKILL.conflict-laptop-studio.md")));

    // 保留当前: a copy dropped by DELETE with the version read.
    writeFileSync(join(skills, "deploy-checklist", "SKILL.conflict-work-station.md"), "older\n");
    const other = encodeURIComponent("skills/deploy-checklist/SKILL.conflict-work-station.md");
    assert.equal((await s.ask(s.owner, "DELETE", `/memory?path=${other}&baseHash=${sha("x")}`)).status, 409);
    assert.equal((await s.ask(s.owner, "DELETE", `/memory?path=${other}&baseHash=${sha("older\n")}`)).status, 200);

    // The skill deleted whole: never with a key of this machine's in it, never by a viewer, never MEMORY.md.
    writeFileSync(join(skills, "deploy-checklist", "host.key"), "secret\n", { mode: 0o600 });
    const priv = await s.ask(s.owner, "DELETE", "/memory?path=skills%2Fdeploy-checklist");
    assert.equal(priv.status, 403, priv.text);
    assert.equal(priv.json.errorCode.key, "station.refused.memory.privateFile");
    rmSync(join(skills, "deploy-checklist", "host.key"));
    assert.equal((await s.ask(s.viewer, "DELETE", "/memory?path=skills%2Fdeploy-checklist")).status, 403);
    assert.equal((await s.ask(s.owner, "DELETE", "/memory?path=MEMORY.md")).status, 400);
    const gone = await s.ask(s.owner, "DELETE", "/memory?path=skills%2Fdeploy-checklist");
    assert.equal(gone.status, 200, gone.text);
    assert.deepEqual(gone.json, { ok: true });
    assert.throws(() => statSync(join(skills, "deploy-checklist")));
    assert.deepEqual((await s.ask(s.owner, "DELETE", "/memory?path=skills%2Fdeploy-checklist")).json, { error: "no such skill" });
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: memory-reader & memory-edit (GET/PUT /memory, workspace isolation, 409/413/400/404/403)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  const elsewhere = mkdtempSync(join(tmpdir(), "bb-mem-other-"));
  try {
    // GET /memory: home vs joined workspace distinct MEMORY.md
    const homeMem = await s.ask(s.owner, "GET", "/memory");
    assert.equal(homeMem.status, 200, homeMem.text);
    assert.equal(homeMem.json.global.text, "- old line\n");
    const joinedMem = await s.ask(s.joined, "GET", "/memory");
    assert.equal(joinedMem.status, 200, joinedMem.text);
    assert.equal(joinedMem.json.global.text, "joined only\n");

    // PUT /memory: stale baseHash -> 409, valid baseHash -> 200 + 0644 on disk
    const stale = await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: "- mine\n", baseHash: sha("- wrong\n") });
    assert.equal(stale.status, 409, stale.text);
    const updated = "- old line\n- new line\n";
    const ok = await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: updated, baseHash: sha("- old line\n") });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.hash, sha(updated));
    assert.equal(readFileSync(join(s.a.data, "agent", "MEMORY.md"), "utf8"), updated);
    assert.equal(statSync(join(s.a.data, "agent", "MEMORY.md")).mode & 0o777, 0o644);

    // Invalid paths -> 400, missing skill -> 404, symlink -> 403
    for (const badPath of ["PROJECTS.jsonl", "skills/release/run.sh", "../MEMORY.md", "/etc/passwd"]) {
      assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: badPath, text: "x" })).status, 400, `badPath=${badPath}`);
    }
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "skills/nothing/SKILL.md", text: "x", baseHash: "" })).status, 404);
    writeFileSync(join(elsewhere, "SKILL.md"), "theirs\n");
    symlinkSync(elsewhere, join(s.a.data, "agent", "skills", "borrowed"));
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "skills/borrowed/SKILL.md", text: "mine\n" })).status, 403);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
    await s.close();
  }
});
