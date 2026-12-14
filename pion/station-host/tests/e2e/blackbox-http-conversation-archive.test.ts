// Black-box parity of station/test/conversation-archive.test.ts against `stillfail-station-pion`, over the member door:
// a conversation (a chat and the agent a member added to it) is archived and brought back whole, by hand through
// either member or by the station's own auto-archive, its home chat hidden and shown with it; a message in its chat
// brings an auto-archived conversation back; auto-archive takes a conversation only once every member is idle; a
// conversation from before whose anchor has no `conv` is archived through its other member with the anchor's home
// chat hidden; and the binary's own database answers the archive statements by the sessions key and sessions_conv.
// Before them: the routes' RBAC, workspace isolation, delete and the change told on GET /events.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ARCHIVE_SESSION_SQL, UNARCHIVE_SESSION_SQL } from "../../../../station/src/store/store.ts";
import { AUTO, MANUAL } from "../../../../station/src/store/rows.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /threads/:id/archive, /sessions/:key/archive & DELETE /sessions/:key enforce lifecycle, RBAC & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Archive Me" });
    assert.equal(s1.status, 200, s1.text);
    const key = s1.json.key as string;
    const tid = s1.json.thread.id as number;
    const ek = encodeURIComponent(key);

    // 1. Viewer refused 403 on all archive/unarchive/delete routes.
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/archive`, {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/threads/${tid}/archive`)).status, 403);
    assert.equal((await ask(homeViewer, "POST", `/sessions/${ek}/archive`, {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/sessions/${ek}/archive`)).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/sessions/${ek}`)).status, 403);

    // 2. Cross-workspace isolation: w2 owner sees 404 on all archive/delete routes for w1 session/thread.
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/archive`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/threads/${tid}/archive`)).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/archive`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}/archive`)).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}`)).status, 404);

    // Unknown thread/session -> 404.
    assert.equal((await ask(homeOwner, "POST", "/threads/999999/archive", {})).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/sessions/chat%3Ano-such")).status, 404);

    // 3. Archive & unarchive thread, then archive & unarchive session, verifying archivedAt transitions.
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/archive`, {})).status, 200);
    assert.equal((await ask(homeOwner, "DELETE", `/threads/${tid}/archive`)).status, 200);
    const archivedS1 = await ask(homeOwner, "POST", `/sessions/${ek}/archive`, {});
    assert.equal(archivedS1.status, 200, archivedS1.text);
    assert.equal(typeof archivedS1.json?.archivedAt, "number");
    const unarchivedS1 = await ask(homeOwner, "DELETE", `/sessions/${ek}/archive`);
    assert.equal(unarchivedS1.status, 200, unarchivedS1.text);
    assert.equal(unarchivedS1.json?.archivedAt, null);

    // 4. Delete an active (unarchived) session immediately after unarchive succeeds 200 (no spurious 409 from warm restore),
    // and subsequent GET/DELETE return 404.
    const delActive = await ask(homeOwner, "DELETE", `/sessions/${ek}`);
    assert.equal(delActive.status, 200, delActive.text);
    assert.deepEqual(delActive.json, { ok: true });
    assert.equal((await ask(homeOwner, "GET", `/sessions/${ek}`)).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek}`)).status, 404);

    // 5. Archive a second session while listening on GET /events SSE -> verify chat-changed broadcast, then delete the archived session; subsequent GET/DELETE return 404.
    const sseStream = await homeOwner.conn.openBi();
    await writeLine(sseStream, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
    await sseStream.finish();
    const sseReader = new LineReader(sseStream);
    const sseHead = await sseReader.line();
    assert.equal(sseHead.status, 200);
    let sseBuf = "";
    const sseEvents: Array<{ event?: string; data?: string }> = [];
    const ssePump = (async () => {
      try {
        for (;;) {
          const ch = await sseReader.chunk();
          if (ch === null) break;
          sseBuf += ch.toString("utf8");
          for (;;) {
            const idx = sseBuf.indexOf("\n\n");
            if (idx < 0) break;
            const blk = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            const ev: { event?: string; data?: string } = {};
            for (const l of blk.split("\n")) {
              const s = l.replace(/\r$/, "");
              if (s.startsWith("event:")) ev.event = s.slice(6).trim();
              else if (s.startsWith("data:")) ev.data = ev.data ? `${ev.data}\n${s.slice(5).trim()}` : s.slice(5).trim();
            }
            if (ev.event || ev.data) sseEvents.push(ev);
          }
        }
      } catch {}
    })();

    const s2 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Archive Then Delete" });
    assert.equal(s2.status, 200, s2.text);
    const ek2 = encodeURIComponent(s2.json.key as string);
    const tid2 = s2.json.thread.id as number;
    const archivedS2 = await ask(homeOwner, "POST", `/sessions/${ek2}/archive`, {});
    assert.equal(archivedS2.status, 200, archivedS2.text);
    assert.equal(typeof archivedS2.json?.archivedAt, "number");
    await given("SSE notifies archive of tid2", () => sseEvents.some((e) => (e.event === "chat-changed" || e.event === "session") && e.data?.includes(String(tid2))), station.err);

    // Unarchive then re-archive via thread endpoint verifies full round-trip persistence in GET /sessions/:key.
    const unarch2 = await ask(homeOwner, "DELETE", `/threads/${tid2}/archive`);
    assert.equal(unarch2.status, 200, unarch2.text);
    const getUnarch2 = await ask(homeOwner, "GET", `/sessions/${ek2}`);
    assert.equal(getUnarch2.status, 200, getUnarch2.text);
    assert.equal(getUnarch2.json?.session?.archivedAt ?? null, null, getUnarch2.text);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid2}/archive`, {})).status, 200);

    const delArchived = await ask(homeOwner, "DELETE", `/sessions/${ek2}`);
    assert.equal(delArchived.status, 200, delArchived.text);
    assert.deepEqual(delArchived.json, { ok: true });
    assert.equal((await ask(homeOwner, "GET", `/sessions/${ek2}`)).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek2}`)).status, 404);
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await ssePump.catch(() => {});
    return;
  } finally {
    await Promise.all(eps.map((e) => e.close())).catch(() => {});
    await station.stop().catch(() => {});
  }
});

/// A station in w1 (auto-archive after `autoArchiveDays`, none kept for being recent) with two Slack bots b1 and b2 and
/// its owner on the member door; a development station, whose `POST /dev/inject` takes a Slack message in as the
/// bots' Socket Mode would (Slack's Web API of the test's answers every call).
async function boot(extra: object = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const slack = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: "999.000001", team_id: "T1", user_id: "UBOT", url: "ws://127.0.0.1:1/never" })));
  });
  await new Promise<void>((r) => slack.listen(0, "127.0.0.1", () => r()));
  const bot = (id: string) => ({ id, kind: "slack", enabled: true, mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, slack: { appToken: `xapp-1-${id}`, botToken: `xoxb-${id}`, team: { id: "T1", name: "Acme" }, botName: id } });
  const a = stationDir({
    language: "en",
    autoArchiveKeep: 0,
    // (no agent kept warm after its turn, which keeps it from being archived, nor nudged after it)
    maxWarmClaude: 0,
    warmMinutes: 0,
    maxNudges: 0,
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [bot("b1"), bot("b2")],
    ...extra,
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys };
  const p = await plane(() => membership);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_DEV: "1", STILLFAIL_SLACK_API: `http://127.0.0.1:${(slack.address() as AddressInfo).port}/api`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-w1", email: "ada@example.com" }));
  assert.ok(owner.helloReply.ok);
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const session = (key: string) => db.prepare("SELECT archived_at, archived_by, conv FROM sessions WHERE key = ?").get(key) as { archived_at: number | null; archived_by: string | null; conv: string | null } | undefined;
  const bothJoined = (ts: string) => (db.prepare("SELECT COUNT(*) AS n FROM thread_sessions m JOIN threads t ON t.id = m.thread WHERE t.channel = 'C1' AND t.thread_ts = ?").get(ts) as { n: number }).n;
  const thread = (id: number) => db.prepare("SELECT hidden_at, archived_at FROM threads WHERE id = ?").get(id) as { hidden_at: number | null; archived_at: number | null };
  /// What Slack user U1 says in thread C1/<ts>, to bot `connect` (a mention) or to the thread (not addressed).
  const inject = async (connect: string, ts: string, text: string, threadTs = ts, addressed = true) => {
    const r = await ask("POST", "/dev/inject", { connect, channel: "C1", ts, threadTs, user: "U1", text, addressed });
    assert.equal(r.status, 200, r.text);
  };
  /// One Slack thread both bots were mentioned in: one conversation of two, b1's the anchor. The Slack thread is no
  /// session's own (store.ts `openThread`): the conversation's home is the still.fail chat opened for it
  /// (`POST /threads`, lifecycle.ts `ensureConversationChat`).
  const conversation = async (ts: string) => {
    const anchor = `b1:C1:${ts}`;
    const member = `b2:C1:${ts}`;
    await inject("b1", ts, "<@B1> start");
    await given("b1's session", () => session(anchor), station.err);
    await inject("b2", `${ts}1`, "<@B2> join", ts);
    await given("b2's session", () => session(member), station.err);
    // (each mention's turn over, so nothing the station does later moves their times)
    const settled = (key: string) => (db.prepare("SELECT COUNT(*) AS n, COUNT(ended_at) AS ended FROM turns WHERE session_key = ?").get(key) as { n: number; ended: number });
    await given("both turns ended", () => [anchor, member].every((k) => settled(k).n >= 1 && settled(k).n === settled(k).ended && session(k)!.archived_at === null) &&
      (db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE key IN (?, ?) AND COALESCE(running, 0) = 0").get(anchor, member) as { n: number }).n === 2, station.err);
    // (and their agents' processes ended, none kept warm: a warm one keeps its session from being archived)
    const runners = join(a.data, "run", "runners");
    await given("no agent process left", () => !existsSync(runners) || readdirSync(runners).filter((n) => n.endsWith(".json")).length === 0,
      () => (existsSync(runners) ? readdirSync(runners).join(",") : "") + station.err());
    assert.equal(session(member)!.conv, anchor, "the second bot is in the first's conversation");
    const slack = db.prepare("SELECT id, home FROM threads WHERE channel = 'C1' AND thread_ts = ?").get(ts) as { id: number; home: string | null };
    assert.equal(slack.home, null, "the Slack thread is no session's own");
    const opened = await ask("POST", "/threads", { session: anchor });
    assert.equal(opened.status, 200, opened.text);
    const home = (db.prepare("SELECT id FROM threads WHERE home = ? AND surface = 'chat' ORDER BY id LIMIT 1").get(anchor) as { id: number }).id;
    return { anchor, member, home, slack: slack.id };
  };
  const close = async () => {
    db.close();
    await ep.close();
    await station.stop();
    slack.closeAllConnections();
    slack.close();
  };
  return { a, out, station, ask, db, session, thread, inject, conversation, bothJoined, close };
}

test("blackbox: a conversation is archived and brought back whole, by hand or by the station, its home chat hidden and shown with it", { skip, timeout: 90000 }, async () => {
  const s = await boot({ autoArchiveDays: 1 });
  try {
    const { anchor, member, home, slack } = await s.conversation("100.1");
    // Archiving through the member that is not the anchor archives both, at one time, and hides the home chat.
    const archived = await s.ask("POST", `/sessions/${encodeURIComponent(member)}/archive`, {});
    assert.equal(archived.status, 200, archived.text);
    assert.notEqual(s.session(anchor)!.archived_at, null);
    assert.equal(s.session(anchor)!.archived_at, s.session(member)!.archived_at);
    assert.equal(s.session(anchor)!.archived_by, MANUAL);
    assert.notEqual(s.thread(home).hidden_at, null);
    assert.equal(s.thread(slack).hidden_at, null, "the Slack thread, no session's own, is not hidden with them");
    // Brought back through the anchor: both, the home chat shown.
    const back = await s.ask("DELETE", `/sessions/${encodeURIComponent(anchor)}/archive`);
    assert.equal(back.status, 200, back.text);
    assert.equal(s.session(anchor)!.archived_at, null);
    assert.equal(s.session(member)!.archived_at, null);
    assert.equal(s.thread(home).hidden_at, null);
    // And the other way round: archived through the anchor, brought back through the member.
    assert.equal((await s.ask("POST", `/sessions/${encodeURIComponent(anchor)}/archive`, {})).status, 200);
    assert.notEqual(s.session(member)!.archived_at, null);
    assert.notEqual(s.thread(home).hidden_at, null);
    assert.equal((await s.ask("DELETE", `/sessions/${encodeURIComponent(member)}/archive`)).status, 200);
    assert.equal(s.session(anchor)!.archived_at, null);
    assert.equal(s.session(member)!.archived_at, null);
    assert.equal(s.thread(home).hidden_at, null);
    // The station archives it once idle past autoArchiveDays (as three days on: last active, and last shown by the
    // unarchiving above, then): both together, the home chat hidden.
    const old = Date.now() - 3 * 86_400_000;
    s.db.prepare("UPDATE sessions SET last_active_at = ?, shown_at = ? WHERE key IN (?, ?)").run(old, old, anchor, member);
    await given("the station archived the conversation", () => s.session(anchor)!.archived_at !== null && s.session(member)!.archived_at !== null,
      () => JSON.stringify(s.db.prepare("SELECT key, running, last_active_at, shown_at, archived_at FROM sessions").all()) + JSON.stringify(s.db.prepare("SELECT id, session_key, kind, ended_at FROM turns").all()));
    assert.equal(s.session(anchor)!.archived_at, s.session(member)!.archived_at);
    assert.equal(s.session(member)!.archived_by, AUTO);
    await given("its home chat hidden", () => s.thread(home).hidden_at !== null, s.station.err);
    // A new message in its Slack thread brings the whole conversation back and shows the home chat.
    await s.inject("b1", "100.2", "wake up", "100.1", false);
    await given("the conversation back", () => s.session(anchor)!.archived_at === null && s.session(member)!.archived_at === null, s.station.err);
    assert.equal(s.thread(home).hidden_at, null);
  } finally {
    await s.close();
  }
});

test("blackbox: auto-archive takes a conversation only when ALL its members are idle", { skip, timeout: 90000 }, async () => {
  const s = await boot({ autoArchiveDays: 1 });
  try {
    const { anchor, member, home } = await s.conversation("200.1");
    const old = Date.now() - 30 * 86_400_000;
    // The member is running: neither is archived, however long both were idle. (A pass of the station's own runs
    // every 5 s: a lone idle chat beside it shows a pass has run.)
    s.db.prepare("UPDATE sessions SET running = 1 WHERE key = ?").run(member);
    const lone = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Lone" });
    assert.equal(lone.status, 200, lone.text);
    s.db.prepare("UPDATE sessions SET last_active_at = ? WHERE key IN (?, ?, ?)").run(old, anchor, member, lone.json.key);
    await given("a pass archived the lone idle chat", () => s.session(lone.json.key)!.archived_at !== null, s.station.err);
    assert.equal(s.session(anchor)!.archived_at, null, "the idle anchor stays: its member is running");
    assert.equal(s.session(member)!.archived_at, null);
    assert.equal(s.thread(home).hidden_at, null);
    // Once the member is idle too, both are archived together.
    s.db.prepare("UPDATE sessions SET running = 0 WHERE key = ?").run(member);
    await given("both archived", () => s.session(anchor)!.archived_at !== null && s.session(member)!.archived_at !== null,
      () => JSON.stringify(s.db.prepare("SELECT key, running, last_active_at, shown_at, archived_at FROM sessions").all()) + JSON.stringify(s.db.prepare("SELECT session_key, kind, ended_at, declared FROM turns").all()));
    assert.equal(s.session(anchor)!.archived_at, s.session(member)!.archived_at);
  } finally {
    await s.close();
  }
});

test("blackbox: archiving through a member of a conversation from before (anchor conv NULL) archives the anchor and hides its home chat", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    const { anchor, member, home } = await s.conversation("301.1");
    // As stores from before keep it: the anchor's conv NULL, the member's the anchor.
    s.db.prepare("UPDATE sessions SET conv = NULL WHERE key = ?").run(anchor);
    s.db.prepare("UPDATE sessions SET conv = ? WHERE key = ?").run(anchor, member);
    const archived = await s.ask("POST", `/sessions/${encodeURIComponent(member)}/archive`, {});
    assert.equal(archived.status, 200, archived.text);
    assert.notEqual(s.session(member)!.archived_at, null);
    assert.notEqual(s.session(anchor)!.archived_at, null);
    assert.notEqual(s.thread(home).hidden_at, null, "the anchor's home chat is hidden though anchor.conv is NULL");
  } finally {
    await s.close();
  }
});

test("blackbox: the binary's database answers archiving and unarchiving by the sessions key and sessions_conv, never a scan", { skip, timeout: 60000 }, async () => {
  const s = await boot();
  try {
    for (const [label, sql, params] of [
      ["archive", ARCHIVE_SESSION_SQL, [1000, MANUAL, "s1"]],
      ["unarchive", UNARCHIVE_SESSION_SQL, [1000, "s1"]],
    ] as const) {
      const plan = (s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((row) => row.detail).join("\n");
      assert.doesNotMatch(plan, /\bSCAN sessions\b/, `${label} must not full-scan sessions:\n${plan}`);
      assert.match(plan, /sqlite_autoindex_sessions_1/, `${label} must use sessions PK:\n${plan}`);
      assert.match(plan, /sessions_conv/, `${label} must use sessions_conv index:\n${plan}`);
    }
  } finally {
    await s.close();
  }
});

// hub.ts createSession keeps a multi-session connect's thread session as scope "thread", so the second bot mentioned in
// a thread joins the first's conversation (store.ts joinThread settles a birth thread's sessions).
test("blackbox: two bots mentioned in one Slack thread are one conversation", { skip, timeout: 60000 }, async () => {
  const s = await boot();
  try {
    await s.inject("b1", "400.1", "<@B1> start");
    await given("b1's session", () => s.session("b1:C1:400.1"), s.station.err);
    await s.inject("b2", "400.11", "<@B2> join", "400.1");
    await given("both in the thread", () => s.bothJoined("400.1") === 2, s.station.err);
    for (const key of ["b1:C1:400.1", "b2:C1:400.1"]) assert.equal((s.db.prepare("SELECT scope FROM sessions WHERE key = ?").get(key) as { scope: string }).scope, "thread");
    assert.equal(s.session("b2:C1:400.1")!.conv, "b1:C1:400.1");
  } finally {
    await s.close();
  }
});
