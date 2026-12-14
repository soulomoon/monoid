// Black-box parity of station/test/chat-create-opener.test.ts against `stillfail-station-pion`: whom a chat an agent
// opens (chat_create) goes to. A real Slack connect (Web API and Socket Mode of the test's) starts the chat from U1's
// mention and U2's reply; its fake Claude Code turns are the binary's own, and its agent calls chat_create, chat_list
// and slack_api on the binary's agents' door. The chat goes to the person the latest turn worked for (U2, not the
// starter U1), past a background turn, an automated job turn (`system:auto`) and a turn from before turns said whom
// they were for; with no turn of anyone's it goes to the chat's starter; a Slack thread the agent opens with slack_api
// keeps the human starter, never the session key; and a thread from before whose created_by is the session key is
// passed over by chat_create and chat_list(created_by="me").
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { stationDir, fresh, launch, given, binOf, setupRetireHarness, skip, closers, plane, cloudJson, readJson } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// Slack of the test's: the Web API (every call recorded with its form) and a Socket Mode server on the same port.
async function slackMock() {
  const calls: { method: string; form: URLSearchParams; json: any }[] = [];
  const answers = new Map<string, (form: URLSearchParams, json: any) => object>();
  let posted = 0;
  let client: Socket | null = null;
  const heard: any[] = [];
  const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => resolve(b)); });
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    const form = new URLSearchParams(text);
    const method = (req.url ?? "").replace(/^\/api\//, "").split("?")[0]!;
    calls.push({ method, form, json });
    const field = (k: string) => form.get(k) ?? json?.[k] ?? null;
    const ok = (o: object) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...o })); };
    const given = answers.get(method);
    if (given) return ok(given(form, json));
    if (method === "auth.test") return ok({ team_id: "T1", team: "Acme", user_id: "UBOT", bot_id: "B1", user: "bot", url: "https://acme.slack.com/" });
    if (method === "apps.connections.open") return ok({ url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket` });
    if (method === "chat.postMessage") return ok({ ts: `9000.${String(++posted).padStart(6, "0")}`, channel: field("channel") });
    if (method === "users.info") return ok({ user: { id: field("user"), real_name: `Real ${field("user")}`, profile: { display_name: String(field("user")) } } });
    if (method === "conversations.info") return ok({ channel: { id: field("channel"), name: "general", is_channel: true } });
    return ok({});
  });
  server.on("upgrade", (req, sock: Socket) => {
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    client = sock;
    let buf = Buffer.alloc(0);
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0]! & 0x0f;
        let len = buf[1]! & 0x7f;
        let at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        const masked = (buf[1]! & 0x80) !== 0;
        const need = at + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        const mask = masked ? buf.subarray(at, at + 4) : null;
        const frame = Buffer.from(buf.subarray(at + (masked ? 4 : 0), need));
        if (mask) for (let i = 0; i < frame.length; i++) frame[i]! ^= mask[i % 4]!;
        buf = buf.subarray(need);
        if (op === 1) heard.push(JSON.parse(frame.toString("utf8")));
        else if (op === 9) sock.write(Buffer.concat([Buffer.from([0x8a, frame.length]), frame]));
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { client?.destroy(); server.closeAllConnections(); server.close(); });
  const send = (obj: object) => {
    const frame = Buffer.from(JSON.stringify(obj));
    assert.ok(frame.length < 65536);
    const head = frame.length < 126 ? Buffer.from([0x81, frame.length]) : Buffer.from([0x81, 126, frame.length >> 8, frame.length & 0xff]);
    client!.write(Buffer.concat([head, frame]));
  };
  let envelopes = 0;
  /// A Slack event over Socket Mode, given once its envelope was acknowledged.
  const event = async (ev: object) => {
    const id = `e-${++envelopes}`;
    send({ type: "events_api", envelope_id: id, payload: { team_id: "T1", event: ev } });
    await given(`envelope ${id} acknowledged`, () => heard.some((m) => m.envelope_id === id));
  };
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, answers, connected: () => client !== null, send, event };
}

/// A station with a Slack connect `cl` (Claude Code bound) whose fake agent posts `cl-<n>` and all_done each turn.
async function boot() {
  const slack = await slackMock();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [{ id: "cl", kind: "slack", enabled: true, mode: "multi-session", bind: { runtime: "claude", profile: "cc" }, slack: { appToken: "xapp-1-test", botToken: "xoxb-test", team: { id: "T1", name: "Acme" }, botName: "bot" } }],
  });
  // In a workspace, as a station posting to Slack and starting jobs is (refused outside one).
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }] }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "a", peers: [{ id: a.id, name: "a", ips: [] }] });
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("cl"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_SLACK_API: `${slack.origin}/api` });
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  await given("the Socket Mode connection", () => slack.connected(), station.err);
  slack.send({ type: "hello" });
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  closers.push(() => db.close());
  const one = <T>(sql: string, ...p: (string | number | null)[]) => db.prepare(sql).get(...p) as T | undefined;
  const all = <T>(sql: string, ...p: (string | number | null)[]) => db.prepare(sql).all(...p) as T[];
  const mcp = async (key: string, name: string, args: object) => {
    const token = one<{ token: string }>("SELECT token FROM sessions WHERE key = ?", key)!.token;
    const res = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.equal(json.error, undefined, JSON.stringify(json));
    const text = (json.result?.content ?? []).map((c: any) => c.text ?? "").join("\n");
    return { isError: json.result?.isError === true, text };
  };
  /// The chats a session opened (opened_chats, parent `key`), oldest first.
  const openedBy = (key: string) => all<{ child: string; key: string }>("SELECT child, key FROM opened_chats WHERE parent = ? ORDER BY rowid", key);
  /// The created_by of a child's home chat: the thread the station opened for it.
  const homeChat = (child: string) => one<{ created_by: string | null }>(
    "SELECT t.created_by FROM threads t JOIN thread_sessions m ON m.thread = t.id WHERE m.session = ? ORDER BY t.id LIMIT 1", child);
  const sessionOf = (key: string) => one<{ created_by: string | null }>("SELECT created_by FROM sessions WHERE key = ?", key);
  const turnsEnded = (key: string) => one<{ n: number }>("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", key)!.n;
  const latestTurnPerson = (key: string) =>
    one<{ person: string }>("SELECT person FROM turns WHERE session_key = ? AND person IS NOT NULL AND person NOT IN ('', 'system:auto') ORDER BY started_at DESC LIMIT 1", key)?.person ?? null;
  /// U1's mention opening thread C1/<ts>; its session once its first turn ended.
  const mention = async (ts: string, text: string) => {
    await slack.event({ type: "app_mention", channel: "C1", user: "U1", text, ts });
    const key = await given("the mention's session", () => one<{ key: string }>(
      "SELECT m.session AS key FROM thread_sessions m JOIN threads t ON t.id = m.thread WHERE t.channel = 'C1' AND t.thread_ts = ?", ts)?.key, station.err);
    await given("the first turn ended", () => turnsEnded(key) >= 1, station.err);
    // (the chat's starter: who began it, as the session says it; its thread says the same, held below)
    const starter = one<{ created_by: string }>("SELECT created_by FROM sessions WHERE key = ?", key)!.created_by;
    return { key, starter };
  };
  const close = async () => {
    await station.stop();
  };
  return { a, out, slack, station, db, one, all, mcp, openedBy, homeChat, sessionOf, turnsEnded, latestTurnPerson, mention, close };
}

test("blackbox: a chat opened in a chat of several people goes to the one whose message the turn answers, not the chat's starter", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    // U1 starts the thread; U2 then asks the agent there.
    const { key, starter } = await s.mention("100.000100", "<@UBOT> ship it");
    assert.equal(starter, "slack:cl:U1");
    await s.slack.event({ type: "message", channel: "C1", user: "U2", text: "<@UBOT> and build android", ts: "101.000100", thread_ts: "100.000100" });
    await given("U2's turn ended", () => s.turnsEnded(key) >= 2, s.station.err);
    const asker = s.latestTurnPerson(key);
    assert.ok(asker !== null && asker !== starter && asker.endsWith("U2"), `the turn works for U2: ${asker} (starter ${starter})`);
    // (a runtime named: the asker never ran one here for the station to take theirs)
    const made = await s.mcp(key, "chat_create", { for: "me", key: "android", text: "build the android app", runtime: "claude" });
    assert.equal(made.isError, false, made.text);
    const child = s.openedBy(key)[0]!.child;
    assert.equal(s.homeChat(child)!.created_by, asker, "the asker's chat, not the starter's");
    assert.equal(s.sessionOf(child)!.created_by, asker);
    // A turn no one's message started (a background one, as the store starts it: no person) goes on with the one
    // before's: still the asker's.
    s.db.prepare("INSERT INTO turns (id, session_key, kind, started_at, person) VALUES ('background-1', ?, 'background', ?, NULL)").run(key, Date.now());
    assert.equal(s.latestTurnPerson(key), asker);
    const ios = await s.mcp(key, "chat_create", { for: "me", key: "ios", text: "build the ios app", runtime: "claude" });
    assert.equal(ios.isError, false, ios.text);
    const iosChild = s.openedBy(key).find((o) => o.key === "ios")!.child;
    assert.notEqual(iosChild, child);
    assert.equal(s.homeChat(iosChild)!.created_by, asker);
    assert.equal(s.sessionOf(iosChild)!.created_by, asker);
    s.db.prepare("UPDATE turns SET ended_at = ? WHERE id = 'background-1'").run(Date.now());
    // An automated one (the turn a job's ending starts, the binary's own) is no one's: `system:auto`, passed over.
    const job = await s.mcp(key, "job_start", { name: "quick", command: "echo done" });
    assert.equal(job.isError, false, job.text);
    await given("the job exited", () => s.one<{ state: string }>("SELECT state FROM jobs WHERE name = 'quick'")?.state === "exited", s.station.err);
    const jobTurn = await given("the turn the job's end started", () => s.one<{ id: string; person: string | null; ended_at: number | null }>(
      "SELECT id, person, ended_at FROM turns WHERE session_key = ? AND id <> 'background-1' AND started_at >= (SELECT started_at FROM turns WHERE id = 'background-1') ORDER BY started_at LIMIT 1", key),
      () => `${JSON.stringify(s.all("SELECT id, kind, person, ended_at FROM turns WHERE session_key = ?", key))} ${s.station.err()}`);
    assert.equal(jobTurn.person, "system:auto", "the turn a job's end starts works for no one");
    await given("the job's turn ended", () => s.one<{ ended_at: number | null }>("SELECT ended_at FROM turns WHERE id = ?", jobTurn.id)?.ended_at != null, s.station.err);
    assert.equal(s.latestTurnPerson(key), asker);
    // (nor a turn from before turns said whom they were for, after the asker's: passed over too)
    s.db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, person) VALUES ('old-1', ?, 'input', ?, ?, 'completed', NULL)").run(key, Date.now(), Date.now());
    assert.equal(s.latestTurnPerson(key), asker);
    const web = await s.mcp(key, "chat_create", { for: "me", key: "web", text: "build the web app", runtime: "claude" });
    assert.equal(web.isError, false, web.text);
    const webChild = s.openedBy(key).find((o) => o.key === "web")!.child;
    assert.ok(webChild !== child && webChild !== iosChild);
    assert.equal(s.homeChat(webChild)!.created_by, asker);
    assert.equal(s.sessionOf(webChild)!.created_by, asker);
    assert.equal(s.openedBy(key).length, 3);
  } finally {
    await s.close();
  }
});

test("blackbox: an agent whose turns never worked for anyone opens a chat for its chat's starter", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    const { key, starter } = await s.mention("200.000100", "<@UBOT> ship it");
    // As a session from before turns said whom they worked for.
    s.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    assert.equal(s.latestTurnPerson(key), null);
    const made = await s.mcp(key, "chat_create", { for: "me", key: "android", text: "build the android app", runtime: "claude" });
    assert.equal(made.isError, false, made.text);
    const child = s.openedBy(key)[0]!.child;
    assert.equal(s.homeChat(child)!.created_by, starter);
    assert.equal(s.sessionOf(child)!.created_by, starter);
  } finally {
    await s.close();
  }
});

test("blackbox: opening a new platform thread via slack_api records the session's human starter, never the session key", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    const { key, starter } = await s.mention("300.000100", "<@UBOT> announce release");
    assert.equal(starter, "slack:cl:U1");
    // The agent starts a new Slack thread in another channel via slack_api.
    s.slack.answers.set("chat.postMessage", (form, json) => ({ channel: form.get("channel") ?? json?.channel, ts: "2000.000100" }));
    const sent = await s.mcp(key, "slack_api", { method: "chat.postMessage", params: { channel: "C2", text: "release notes" } });
    assert.equal(sent.isError, false, sent.text);
    const call = s.slack.calls.filter((c) => c.method === "chat.postMessage").at(-1)!;
    assert.equal(call.form.get("channel") ?? call.json?.channel, "C2");
    const opened = await given("the opened C2 thread", () => s.one<{ created_by: string | null }>("SELECT created_by FROM threads WHERE channel = 'C2' AND thread_ts = '2000.000100'"), s.station.err);
    assert.equal(opened.created_by, starter, "new outbound platform thread must keep the human starter, not the session key");
    s.slack.answers.delete("chat.postMessage");
    // Even if turns have no person (legacy / pre-attribution turns), chat_create stays on the starter.
    s.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    const made = await s.mcp(key, "chat_create", { for: "me", key: "followup", text: "check rollout", runtime: "claude" });
    assert.equal(made.isError, false, made.text);
    const child = s.openedBy(key)[0]!.child;
    assert.equal(s.sessionOf(child)!.created_by, starter);
    assert.equal(s.homeChat(child)!.created_by, starter);
  } finally {
    await s.close();
  }
});

test("blackbox: a legacy thread whose created_by was written as the session key is skipped by chat_create and chat_list(me)", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    const { key, starter } = await s.mention("400.000100", "<@UBOT> track rollout");
    assert.equal(starter, "slack:cl:U1");
    // A legacy outbound thread opened before the fix, its created_by the parent session key, joined last.
    const surface = s.one<{ surface: string }>("SELECT surface FROM threads WHERE channel = 'C1' AND thread_ts = '400.000100'")!.surface;
    const now = Date.now();
    const polluted = Number(s.db.prepare("INSERT INTO threads (surface, channel, thread_ts, created_at, created_by) VALUES (?, 'C_POLLUTED', '3000.000100', ?, ?)").run(surface, now, key).lastInsertRowid);
    s.db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'cl', ?)").run(polluted, key, now + 1);
    s.db.prepare("UPDATE turns SET person = NULL WHERE session_key = ?").run(key);
    const made = await s.mcp(key, "chat_create", { for: "me", key: "sub", text: "verify metrics", runtime: "claude" });
    assert.equal(made.isError, false, made.text);
    const child = s.openedBy(key)[0]!.child;
    assert.equal(s.sessionOf(child)!.created_by, starter, "the starter, never a polluted thread's created_by === session key");
    assert.equal(s.homeChat(child)!.created_by, starter);
    const listed = await s.mcp(key, "chat_list", { created_by: "me" });
    assert.equal(listed.isError, false, listed.text);
    assert.ok(listed.text.includes(child), `chat_list(created_by="me") must resolve to ${starter}, got: ${listed.text}`);
  } finally {
    await s.close();
  }
});

// hub.ts openSlackThread records the Slack thread a mention opens as `slack:<connect>:<user>`'s, as its session.
test("blackbox: the Slack thread a mention opens is recorded as its starter's, slack:<connect>:<user>, as its session", { skip, timeout: 90000 }, async () => {
  const s = await boot();
  try {
    const { key, starter } = await s.mention("500.000100", "<@UBOT> ship it");
    assert.equal(starter, "slack:cl:U1");
    assert.equal(s.one<{ created_by: string }>("SELECT created_by FROM threads WHERE channel = 'C1' AND thread_ts = '500.000100'")!.created_by, starter, key);
  } finally {
    await s.close();
  }
});
