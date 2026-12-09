// Black-box HTTP member-door parity tests (Batch 3D): sessions & threads lifecycle
// (POST /sessions validation & clientKey idempotency, archive/unarchive session & thread,
// DELETE /sessions/:key, /stop /evict /warm /compact /clear /settings /cancel-retry /transcript,
// /jobs & DELETE /sessions/:key/jobs & POST /jobs/:id/stop, POST /batch, viewer 403 RBAC,
// and workspace isolation) against the compiled `stillfail-station-pion` binary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" }, models: ["gpt-6-sol"] },
    ],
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
  const joined = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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
    return { status: r.status, headers: r.headers, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, member, viewer, joined, ask, close };
}

test("blackbox HTTP: sessions create validation, clientKey idempotency, archive/unarchive session & thread, DELETE session, viewer 403", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    // Missing runtime / unknown profile refused 400; viewer refused 403.
    assert.equal((await s.ask(s.member, "POST", "/sessions", {})).status, 400);
    assert.equal((await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "nope" })).status, 400);
    assert.equal((await s.ask(s.viewer, "POST", "/sessions", { runtime: "claude" })).status, 403);

    // clientKey idempotency returns the same session.
    const c1 = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc", clientKey: "ck-1", title: "Idem" });
    assert.equal(c1.status, 200, c1.text);
    const c2 = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc", clientKey: "ck-1", title: "Idem" });
    assert.equal(c2.status, 200, c2.text);
    assert.equal(c2.json.key, c1.json.key);

    const key = c1.json.key as string;
    const encKey = encodeURIComponent(key);
    const threadId = c1.json.thread.id as number;
    const info = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    const workspace = (info.json.session ?? info.json).workspace as string;
    assert.ok(existsSync(workspace));

    // Viewer refused 403 on archive / delete; joined workspace gets 404.
    assert.equal((await s.ask(s.viewer, "POST", `/sessions/${encKey}/archive`)).status, 403);
    assert.equal((await s.ask(s.viewer, "DELETE", `/sessions/${encKey}`)).status, 403);
    assert.equal((await s.ask(s.joined, "POST", `/sessions/${encKey}/archive`)).status, 404);
    assert.equal((await s.ask(s.joined, "GET", `/sessions/${encKey}`)).status, 404);

    // Archive & unarchive session.
    const arch = await s.ask(s.member, "POST", `/sessions/${encKey}/archive`);
    assert.equal(arch.status, 200, arch.text);
    assert.equal(arch.json.key, key);
    assert.equal(typeof arch.json.archivedAt, "number");
    const unarch = await s.ask(s.member, "DELETE", `/sessions/${encKey}/archive`);
    assert.equal(unarch.status, 200, unarch.text);
    assert.equal(unarch.json.archivedAt, null);
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/archive")).status, 404);

    // Archiving a session's home thread archives the session; archiving Slack thread is refused 400.
    const cHome = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "Home thread arch" });
    assert.equal(cHome.status, 200, cHome.text);
    const homeTid = cHome.json.thread.id as number;
    const tArch = await s.ask(s.member, "POST", `/threads/${homeTid}/archive`);
    assert.equal(tArch.status, 200, tArch.text);
    assert.equal(tArch.json.id, homeTid);
    const tUnarch = await s.ask(s.member, "DELETE", `/threads/${homeTid}/archive`);
    assert.equal(tUnarch.status, 200, tUnarch.text);

    let slackThreadId = 0;
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
      const r = db.prepare("INSERT INTO threads (surface, channel, thread_ts, created_at) VALUES ('slack:T1', 'C1', '1.1', ?) RETURNING id").get(Date.now()) as any;
      slackThreadId = r.id as number;
      db.close();
    }
    assert.equal((await s.ask(s.member, "POST", `/threads/${slackThreadId}/archive`)).status, 400);

    // DELETE session removes row + workspace dir; unknown -> 404.
    const del = await s.ask(s.member, "DELETE", `/sessions/${encKey}`);
    assert.equal(del.status, 200, del.text);
    assert.deepEqual(del.json, { ok: true });
    assert.equal(existsSync(workspace), false);
    assert.equal((await s.ask(s.member, "DELETE", "/sessions/nope")).status, 404);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: session actions (/stop, /evict, /warm, /compact, /clear, /settings, /cancel-retry, /transcript), /jobs, and POST /batch", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const made = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "Actions" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const encKey = encodeURIComponent(key);
    const thread = made.json.thread.id as number;

    // Unknown session status codes over the member door (workspace-scoped unseen -> 404).
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/evict")).status, 404);
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/warm")).status, 404);
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/compact")).status, 404);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/stop`)).status, 200);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/evict`)).status, 200);

    // /clear without runtime context -> 409.
    const clr = await s.ask(s.member, "POST", `/sessions/${encKey}/clear`);
    assert.equal(clr.status, 409, clr.text);

    // /settings validation: bad fast -> 400, context < 100_000 -> 400, valid context -> 200 + persisted + cleared, profile pin & repick.
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { fast: "yes" })).status, 400);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { context: 5000 })).status, 400);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { context: 300_000 })).status, 200);
    const g1 = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    assert.equal((g1.json.session ?? g1.json).context, 300_000);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { context: null })).status, 200);
    const g2 = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    assert.equal((g2.json.session ?? g2.json).context, undefined);
    const pinRes = await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { model: "claude-opus-5-5", profile: "cc" });
    assert.equal(pinRes.status, 200, pinRes.text);
    assert.equal(pinRes.json.profile, "cc");
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/settings`, { repick: true })).status, 200);
    assert.equal((await s.ask(s.member, "POST", "/sessions/nope/settings", { model: "claude-opus-5-5" })).status, 404);

    // Viewer cannot mutate session settings/stop/clear.
    assert.equal((await s.ask(s.viewer, "POST", `/sessions/${encKey}/settings`, { context: 200_000 })).status, 403);
    assert.equal((await s.ask(s.viewer, "POST", `/sessions/${encKey}/stop`)).status, 403);

    // /cancel-retry validation (seq=0 -> 400, non-matching seq -> 200 no-op, matching seq -> aborts waiting turn).
    let noticeSeq = 0;
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
      const maxN = (db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = ?").get(thread) as any).n as number;
      noticeSeq = maxN + 1;
      db.prepare("INSERT INTO entries (thread, n, ts, kind, author_kind, author, text, at) VALUES (?, ?, '2.0', 'message', 'station', 'station', 'capacity', ?)").run(thread, noticeSeq, Date.now());
      db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail, declared, wait_seconds, about_thread, about_n, about_ts) VALUES ('retry-1', ?, 'input', ?, ?, 'failed', 'overloaded: at capacity', 'waiting', 30, ?, ?, '2.0')").run(key, Date.now(), Date.now(), thread, noticeSeq);
      db.close();
    }
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/cancel-retry`, { thread, seq: 0 })).status, 400);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/cancel-retry`, { thread, seq: noticeSeq + 1 })).status, 200);
    assert.equal((await s.ask(s.member, "POST", `/sessions/${encKey}/cancel-retry`, { thread, seq: noticeSeq })).status, 200);
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      assert.equal((db.prepare("SELECT outcome FROM turns WHERE id = 'retry-1'").get() as any).outcome, "aborted");
      db.close();
    }

    // /transcript: null before file exists, then resolved path once present in profile home.
    assert.deepEqual((await s.ask(s.member, "GET", `/sessions/${encKey}/transcript`)).json, { path: null });
    const rtId = "11111111-aaaa-bbbb-cccc-000000000002";
    {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
      db.prepare("UPDATE sessions SET runtime_session_id = ? WHERE key = ?").run(rtId, key);
      db.close();
    }
    assert.deepEqual((await s.ask(s.member, "GET", `/sessions/${encKey}/transcript`)).json, { path: null });
    const projDir = join(s.a.data, "homes", "cc", "projects", "-project");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, `${rtId}.jsonl`), "");
    const trRes = await s.ask(s.member, "GET", `/sessions/${encKey}/transcript`);
    assert.equal(trRes.status, 200, trRes.text);
    assert.equal(realpathSync(trRes.json.path), realpathSync(join(projDir, `${rtId}.jsonl`)));

    // /jobs & DELETE /sessions/:key/jobs & POST /jobs/nope/stop.
    const jobsEmpty = await s.ask(s.member, "GET", "/jobs");
    assert.equal(jobsEmpty.status, 200, jobsEmpty.text);
    assert.ok(Array.isArray(jobsEmpty.json));
    assert.equal((await s.ask(s.member, "GET", "/jobs?chats=0")).status, 200);
    assert.equal((await s.ask(s.member, "DELETE", "/sessions/nope/jobs")).status, 404);
    assert.deepEqual((await s.ask(s.member, "DELETE", `/sessions/${encKey}/jobs`)).json, { removed: [] });
    assert.equal((await s.ask(s.viewer, "DELETE", `/sessions/${encKey}/jobs`)).status, 403);
    assert.equal((await s.ask(s.viewer, "POST", "/jobs/nope/stop")).status, 403);

    // POST /batch: multiple read paths returned in order; disallowed paths refused 400 per item; >64 paths -> 400.
    const batch = await s.ask(s.viewer, "POST", "/batch", { gets: [`/sessions/${encKey}`, `/threads/${thread}`, "/events"] });
    assert.equal(batch.status, 200, batch.text);
    assert.equal(batch.json.answers.length, 3);
    assert.equal(batch.json.answers[0].status, 200);
    assert.equal(batch.json.answers[1].status, 200);
    assert.equal(batch.json.answers[2].status, 400);
    assert.equal((await s.ask(s.viewer, "POST", "/batch", { gets: Array.from({ length: 65 }, () => `/threads/${thread}`) })).status, 400);
  } finally {
    await s.close();
  }
});
