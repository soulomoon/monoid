// station/test/workspaces-routes.test.ts on the host, over the member door: one station in two workspaces, each
// member lists only their workspace's chats, sessions, threads and jobs (chats from before workspaces, of none, the
// home's), another workspace's session, chat or job is none for them on every route that names one (404, nothing of it
// changed), in a batch as on its own; and the station's own door reads a chat's files as a member does (cold-routes.ts).
// Under scripts/native.ts run (mesh runner), as member-reads.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function ask(conn: Connection, method: string, path: string, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json" } : {} });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("each workspace's members list and reach only its chats, sessions, threads and jobs; another's is none on every route", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [homeEp, joinedEp, viewerEp] = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = (await openAdminConn(homeEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", homeEp.id(), "member"))).conn;
    const joined = (await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "admin"))).conn;
    const w = await ask(home, "POST", "/sessions", { runtime: "claude", profile: "p", title: "home's" });
    const b = await ask(joined, "POST", "/sessions", { runtime: "claude", profile: "p", title: "joined's" });
    assert.equal(w.status, 200, w.text);
    assert.equal(b.status, 200, b.text);
    const c = { w: { key: w.json.key as string, thread: w.json.thread.id as number }, b: { key: b.json.key as string, thread: b.json.thread.id as number } };
    // A chat from before workspaces (no ws): the home workspace's; and a job of each.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("UPDATE sessions SET ws = NULL WHERE key = ?").run(c.w.key);
    const old = await ask(home, "POST", "/sessions", { runtime: "claude", profile: "p", title: "from before" });
    const oldKey = old.json.key as string;
    const oldThread = old.json.thread.id as number;
    db.prepare("UPDATE sessions SET ws = 'w1' WHERE key = ?").run(c.w.key);
    db.prepare("UPDATE sessions SET ws = NULL WHERE key = ?").run(oldKey);
    for (const [id, key] of [["jw", c.w.key], ["jb", c.b.key]]) {
      db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES (?, ?, ?, 'sleep 600', '/tmp', ?, 'running', ?, '/tmp/none.log')").run(id, key, id, `t-${id}`, Date.now());
    }
    db.close();
    const ids = (rows: any, field: string) => (Array.isArray(rows) ? rows : (rows?.sessions ?? rows?.threads ?? rows?.chats ?? rows?.jobs ?? [])).map((x: any) => x[field]).sort();
    assert.deepEqual(ids((await ask(home, "GET", "/sessions")).json, "key"), [c.w.key, oldKey].sort(), "the home's sessions");
    assert.deepEqual(ids((await ask(joined, "GET", "/sessions")).json, "key"), [c.b.key], "the joined's sessions");
    assert.deepEqual(ids((await ask(home, "GET", "/threads")).json, "id"), [c.w.thread, oldThread].sort(), "the home's threads");
    assert.deepEqual(ids((await ask(joined, "GET", "/threads")).json, "id"), [c.b.thread], "the joined's threads");
    assert.deepEqual(ids((await ask(home, "GET", `/threads?session=${encodeURIComponent(c.b.key)}`)).json, "id"), [], "another's by session");
    assert.deepEqual(ids((await ask(home, "GET", "/jobs")).json, "id"), ["jw"], "the home's jobs");
    assert.deepEqual(ids((await ask(joined, "GET", "/jobs")).json, "id"), ["jb"], "the joined's jobs");
    const changed = await ask(joined, "POST", "/changed/sessions", { held: {} });
    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual(changed.json.order, [c.b.key], changed.text);
    // A read-only member still reads a list's changes (admin.ts READS), and changes nothing.
    const viewer = (await openAdminConn(viewerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", viewerEp.id(), "viewer"))).conn;
    const seen = await ask(viewer, "POST", "/changed/sessions", { held: {} });
    assert.equal(seen.status, 200, seen.text);
    assert.deepEqual([...seen.json.order].sort(), [c.w.key, oldKey].sort(), seen.text);
    assert.equal((await ask(viewer, "POST", "/sessions", { runtime: "claude", profile: "p", title: "a viewer's" })).status, 403);
    const bk = encodeURIComponent(c.b.key);
    for (const [method, path, body] of [
      ["GET", `/sessions/${bk}`],
      ["GET", `/sessions/${bk}/timeline`],
      ["GET", `/sessions/${bk}/files?name=x.txt`],
      ["DELETE", `/sessions/${bk}`],
      ["POST", `/sessions/${bk}/archive`],
      ["POST", `/sessions/${bk}/stop`],
      ["POST", `/sessions/${bk}/title`, { title: "mine now" }],
      ["PUT", `/sessions/${bk}/pin`],
      ["GET", `/threads/${c.b.thread}`],
      ["GET", `/threads/${c.b.thread}/entries`],
      ["POST", `/threads/${c.b.thread}/messages`, { text: "hello" }],
      ["PUT", `/threads/${c.b.thread}/read`, { n: 1 }],
      ["POST", `/threads/${c.b.thread}/archive`],
      ["GET", "/jobs/jb"],
      ["GET", "/jobs/jb/log"],
      ["POST", "/jobs/jb/stop"],
      ["POST", "/threads", { session: c.b.key }],
      ["POST", `/threads/${c.w.thread}/sessions`, { session: c.b.key }],
    ] as [string, string, unknown?][]) {
      const r = await ask(home, method, path, body);
      assert.equal(r.status, 404, `${method} ${path}: ${r.status} ${r.text}`);
    }
    assert.equal((await ask(joined, "GET", `/sessions/${encodeURIComponent(oldKey)}`)).status, 404, "one from before is the home's");
    assert.equal((await ask(joined, "GET", `/threads/${c.w.thread}/entries`)).status, 404);
    const batch = await ask(home, "POST", "/batch", { gets: [`/sessions/${bk}`, `/sessions/${encodeURIComponent(c.w.key)}`] });
    assert.deepEqual(batch.json.answers.map((x: any) => x.status), [404, 200], batch.text);
    const rows = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    assert.equal((rows.prepare("SELECT title FROM sessions WHERE key = ?").get(c.b.key) as { title: string }).title, "joined's", "nothing of it changed");
    assert.deepEqual((rows.prepare("SELECT session FROM thread_sessions WHERE thread = ?").all(c.w.thread) as { session: string }[]).map((m) => m.session), [c.w.key]);
    rows.close();
    assert.equal((await ask(joined, "GET", `/sessions/${bk}`)).status, 200);
    assert.equal((await ask(joined, "GET", `/threads/${c.b.thread}/entries`)).status, 200);
    assert.equal((await ask(joined, "GET", "/jobs/jb")).status, 200);
    assert.equal((await ask(home, "GET", `/sessions/${encodeURIComponent(oldKey)}`)).status, 200);
    assert.equal((await ask(home, "GET", `/threads/${c.w.thread}`)).status, 200);
  } finally {
    await homeEp.close();
    await joinedEp.close();
    await viewerEp.close();
    await station.stop();
  }
});

/// A JSON-RPC call on the agents' door for a session's token.
async function tool(door: number, token: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`http://127.0.0.1:${door}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name === "tools/list" ? "tools/list" : "tools/call", params: name === "tools/list" ? {} : { name, arguments: args } }) });
  const j = await r.json() as any;
  return j;
}

const said = (j: any) => ({ text: j.result?.content?.[0]?.text as string, error: j.result?.isError === true });

test("the agents' door and the station's own: git_identity, session_usage, chat_configure, a job's screen and words, a chat's files", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const made = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "p", title: "agent's" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("UPDATE sessions SET created_by = 'lin@example.com' WHERE key = ?").run(key);
    const row = db.prepare("SELECT token, workspace FROM sessions WHERE key = ?").get(key) as { token: string; workspace: string };
    db.close();

    const listed = (await tool(station.door, row.token, "tools/list", {})).result.tools.map((t: any) => t.name);
    for (const name of ["session_usage", "git_identity", "chat_configure", "session_send"]) assert.ok(listed.includes(name), `${name} declared: ${listed}`);

    const set = said(await tool(station.door, row.token, "git_identity", { action: "set", gitName: "Lin", gitEmail: "lin@users.example.com" }));
    assert.ok(!set.error, set.text);
    const file = readJson(join(a.data, "git-identities.json"));
    assert.deepEqual([file.version, file.workspaces.w1["lin@example.com"].gitName], [2, "Lin"], JSON.stringify(file));
    const status = said(await tool(station.door, row.token, "git_identity", {}));
    assert.ok(status.text.includes("\"active\": true"), status.text);
    const local = await fetch(`http://127.0.0.1:${station.door}/admin-api/git-identities`);
    assert.equal(local.status, 200);
    assert.equal(((await local.json()) as any).members[0].gitEmail, "lin@users.example.com");
    const mine = await ask(member, "GET", "/git-identities");
    assert.equal(mine.status, 200, mine.text);

    const usage = JSON.parse(said(await tool(station.door, row.token, "session_usage", {})).text);
    assert.equal(usage.session, key);
    assert.equal(usage.total.modelCalls, 0);

    const self = said(await tool(station.door, row.token, "chat_configure", { chat: "self" }));
    assert.ok(!self.error && JSON.parse(self.text).session === key, self.text);
    const lead = said(await tool(station.door, row.token, "chat_configure", { chat: "self", for: "me" }));
    assert.deepEqual([lead.error, lead.text], [true, "cannot lead your own chat"]);
    const mixed = said(await tool(station.door, row.token, "chat_configure", { model: "x", project: "y" }));
    assert.ok(mixed.error && mixed.text.startsWith("project/tags cannot be combined"), mixed.text);

    // A job's words and its screen: told the agent apart from the chat, the screen through the #jobs program's queue.
    const started = said(await tool(station.door, row.token, "job_start", { name: "ci", command: "sleep 600", watch: true }));
    assert.ok(!started.error, started.text);
    const jdb = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const job = jdb.prepare("SELECT id, token FROM jobs WHERE session_key = ?").get(key) as { id: string; token: string };
    const auth = { authorization: `Bearer ${job.token}` };
    const entries = () => (jdb.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c: number }).c;
    const before = entries();
    const take = await fetch(`http://127.0.0.1:${station.door}/jobs/screen`, { method: "POST", headers: auth, body: `take ${process.pid}` });
    assert.equal(take.status, 200, await take.clone().text());
    assert.deepEqual(await take.json(), { screen: "yours" });
    const held = readJson(join(a.data, "jobs", "screen.json"));
    assert.deepEqual(held.map((c: any) => [c.job, c.pid]), [[job.id, process.pid]], JSON.stringify(held));
    const give = await fetch(`http://127.0.0.1:${station.door}/jobs/screen`, { method: "POST", headers: auth, body: `give ${process.pid}` });
    assert.deepEqual(await give.json(), { screen: "given" });
    assert.deepEqual(readJson(join(a.data, "jobs", "screen.json")), []);
    const odd = await fetch(`http://127.0.0.1:${station.door}/jobs/screen`, { method: "POST", headers: auth, body: "grab 1" });
    assert.equal(odd.status, 400);
    const notify = await fetch(`http://127.0.0.1:${station.door}/jobs/notify`, { method: "POST", headers: auth, body: "the run went green" });
    assert.equal(notify.status, 200, await notify.text());
    assert.equal(entries(), before, "a watch's words are no entry of the chat");
    assert.equal((jdb.prepare("SELECT text FROM job_notices WHERE job_id = ?").get(job.id) as { text: string }).text, "the run went green");
    jdb.close();
    assert.ok(!said(await tool(station.door, row.token, "job_stop", { id: job.id })).error);

    // A chat's file read on the station's own door as a member reads it.
    mkdirSync(join(row.workspace, "uploads"), { recursive: true });
    writeFileSync(join(row.workspace, "uploads", "note.txt"), "hello, file");
    const whole = await fetch(`http://127.0.0.1:${station.door}/admin-api/sessions/${encodeURIComponent(key)}/files?name=note.txt`);
    assert.equal(whole.status, 200);
    assert.equal(await whole.text(), "hello, file");
    const part = await fetch(`http://127.0.0.1:${station.door}/admin-api/sessions/${encodeURIComponent(key)}/parts?name=note.txt&offset=7&length=4`);
    assert.equal(part.status, 200);
    assert.equal(await part.text(), "file");
    assert.equal(part.headers.get("stillfail-total"), "11");
    assert.equal((await fetch(`http://127.0.0.1:${station.door}/admin-api/sessions/${encodeURIComponent(key)}/files?name=gone.txt`)).status, 404);
    assert.equal((await ask(member, "GET", `/sessions/${encodeURIComponent(key)}/files?name=note.txt`)).text, "hello, file");

    // A draft's file on the board: kept from the uploads, read back, staged for a message, put aside as it goes.
    const draft = { id: "d1", owner: "user-lin", rev: 1, at: 1, updatedAt: 1, title: "a task", station: a.id, stationName: "a", files: [{ id: "f1", name: "shot.png", size: 6 }] };
    assert.equal((await ask(member, "PUT", "/board/drafts", { drafts: [draft] })).status, 200);
    const up = await ask(member, "POST", "/uploads?name=shot.png", "PNG!");
    assert.equal(up.status, 200, up.text);
    const kept = await ask(member, "POST", "/board/files", { draft: "d1", file: "f1", path: up.json.path });
    assert.deepEqual([kept.status, kept.json], [200, { files: ["f1"] }], kept.text);
    assert.equal((await ask(member, "GET", "/board/files?draft=d1&file=f1")).text, JSON.stringify("PNG!"));
    const staged = await ask(member, "POST", "/board/stage", { draft: "d1", file: "f1", name: "shot.png" });
    assert.equal(staged.status, 200, staged.text);
    assert.ok(staged.json.path.startsWith(join(a.data, "uploads")), staged.text);
    assert.equal((await ask(member, "PUT", "/board/drafts", { drafts: [{ id: "d1", owner: "user-lin", rev: 2, gone: true, updatedAt: 2 }] })).status, 200);
    assert.equal((await ask(member, "GET", "/board/files?draft=d1&file=f1")).status, 200, "kept aside for the device starting it");
  } finally {
    await ep.close();
    await station.stop();
  }
});
