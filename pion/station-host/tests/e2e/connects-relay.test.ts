// A chat relayed to a connect's channel and to the Slack thread of a message's link (api/routes/hub.ts
// `/threads/:id/relay`, sessions/relay.ts), over the member door and the station's own, against a stand-in of Slack's
// API (STILLFAIL_SLACK_API): the places listed as Node lists them, the note's mentions said as Slack mentions, the
// conversation begun there kept as the chat's agent's, the chat it came from told. Under scripts/native.ts run (mesh
// runner), as connects-routes.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import wsPkg from "../../../../station/node_modules/ws/index.js";
import { DATA as FEISHU_DATA, encode as encodeFeishuFrame } from "../../../../station/src/feishu/frame.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
const { WebSocketServer } = wsPkg;
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { closers, stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Asked = { method: string; path: string; query: URLSearchParams; auth: string; form: URLSearchParams; json: any };

/// Slack's and Feishu's APIs as the routes ask them, each call kept.
async function platforms() {
  const asked: Asked[] = [];
  const said: Record<string, (a: Asked) => unknown | Promise<unknown>> = {};
  const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => resolve(b)); });
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = u.pathname;
    const a: Asked = { method: req.method ?? "GET", path, query: u.searchParams, auth: String(req.headers.authorization ?? ""), form: new URLSearchParams(text), json };
    asked.push(a);
    const answer = (await said[path]?.(a)) ?? { ok: false, error: "unknown_method" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, asked, said, of: (path: string) => asked.filter((a) => a.path === path) };
}

test("a chat relayed to a Slack channel and to a message's thread: listed, posted and kept as Node does", { skip, timeout: 90000 }, async () => {
  const p0 = await platforms();
  const s = p0.said;
  s["/api/auth.test"] = () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "bot", bot_id: "B1" });
  s["/api/users.info"] = () => ({ ok: true, user: { real_name: "Mock Bot", profile: { display_name: "Mock Bot" } } });
  s["/api/apps.connections.open"] = () => ({ ok: true, url: "ws://127.0.0.1:1/never" });
  s["/api/users.conversations"] = () => ({ ok: true, channels: [{ id: "C2", name: "ops", is_private: true }, { id: "C1", name: "general" }], response_metadata: { next_cursor: "" } });
  s["/api/conversations.members"] = () => ({ ok: true, members: ["U1", "U2", "UBOT"], response_metadata: { next_cursor: "" } });
  s["/api/users.list"] = () => ({ ok: true, members: [
    { id: "U1", name: "amy", profile: { display_name: "Amy", real_name: "Amy Lin" } },
    { id: "U2", name: "zed", profile: { display_name: "zed", real_name: "Zed" } },
    { id: "UBOT", is_bot: true, profile: { display_name: "Mock Bot" } },
  ], response_metadata: { next_cursor: "" } });
  s["/api/users.lookupByEmail"] = (a) => (a.form.get("email") === "lin@example.com" ? { ok: true, user: { id: "U9" } } : { ok: false, error: "users_not_found" });
  let n = 0;
  let slowThread = "";
  s["/api/chat.postMessage"] = async (a) => {
    if (slowThread !== "" && a.form.get("thread_ts") === slowThread) await new Promise((r) => setTimeout(r, 80));
    return { ok: true, ts: `1700000000.00010${n++}` };
  };
  // Feishu mock API + WebSocket server for normal group follow-up delivery and topic (`omt_`) origin post-back.
  const feishuSockets: any[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", r));
  closers.push(() => { for (const ws of feishuSockets) ws.close(); wss.close(); });
  wss.on("connection", (ws) => { feishuSockets.push(ws); });
  const wsPort = (wss.address() as { port: number }).port;
  s["/open-apis/auth/v3/tenant_access_token/internal"] = (a) => ({ code: 0, tenant_access_token: a.json?.app_id === "cli_recover" ? "t-rec" : "t-fei", expire: 7200 });
  let recFailOnce = false;
  let recBotInfoCalls = 0;
  s["/open-apis/bot/v3/info"] = (a) => {
    if (a.auth === "Bearer t-rec") {
      if (recFailOnce) {
        recBotInfoCalls++;
        if (recBotInfoCalls === 1) return { code: 99991, msg: "temporary failure" };
      }
      return { code: 0, bot: { app_name: "Rec Bot", open_id: "ou_bot_rec" } };
    }
    return { code: 0, bot: { app_name: "Fei Bot", open_id: "ou_bot" } };
  };
  s["/open-apis/tenant/v2/tenant/query"] = () => ({ code: 0, data: { tenant: { name: "Acme", tenant_key: "tk1" } } });
  s["/callback/ws/endpoint"] = () => ({ code: 0, data: { URL: `ws://127.0.0.1:${wsPort}/feishu`, ClientConfig: { PingInterval: 120 } } });
  s["/open-apis/im/v1/chats"] = () => ({ code: 0, data: { items: [{ chat_id: "oc_flat", name: "Flat Room", chat_mode: "group" }], has_more: false } });
  s["/open-apis/im/v1/chats/oc_flat"] = () => ({ code: 0, data: { chat_mode: "group", group_message_type: "chat" } });
  s["/open-apis/im/v1/chats/oc_topic"] = () => ({ code: 0, data: { chat_mode: "topic" } });
  let noCodeCalls = 0;
  s["/open-apis/im/v1/chats/oc_nocode"] = () => {
    noCodeCalls++;
    return noCodeCalls === 1 ? { data: { chat_mode: "group" } } : { code: 0, data: { chat_mode: "topic" } };
  };
  let feishuMsgN = 0;
  s["/open-apis/im/v1/messages"] = (a) => {
    if (a.method === "GET") {
      if (a.query.get("container_id_type") === "thread" && a.query.get("container_id") === "omt_topic1") {
        return { code: 0, data: { items: [{ message_id: "om_topic_root1" }] } };
      }
      if (a.query.get("container_id_type") === "thread" && a.query.get("container_id") === "omt_fail") {
        return { code: 0, data: { items: [{ message_id: "om_fail_root" }] } };
      }
      return { code: 0, data: { items: [] } };
    }
    feishuMsgN++;
    return { code: 0, data: { message_id: `om_open${feishuMsgN}` } };
  };
  s["/open-apis/im/v1/messages/om_topic_root1/reply"] = () => ({ code: 0, data: { message_id: "om_reply_back1" } });
  s["/open-apis/im/v1/messages/om_fail_root/reply"] = () => ({ code: 230001, msg: "reply refused" });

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
  const pl = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: pl.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: `${p0.origin}/api`, STILLFAIL_FEISHU_API: p0.origin });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const joined = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "user-mo", email: "mo@example.com" }));
    assert.ok(owner.helloReply.ok && joined.helloReply.ok);
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const rows = (sql: string, ...args: (string | number)[]) => { const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true }); const r = d.prepare(sql).all(...args).map((x: any) => ({ ...x })); d.close(); return r; };

    assert.equal((await ask(owner, "POST", "/connects", { slack: { appToken: "xapp-good", botToken: "xoxb-good" }, bind: { runtime: "claude", profile: "p" } })).json.id, "mock-bot");
    const opened = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Plan" });
    assert.equal(opened.status, 200, opened.text);
    const thread = opened.json.thread.id as number;

    // Where it can go: the connect's channels, its bot as config.json has it, the preferred one.
    const places = await ask(owner, "GET", `/threads/${thread}/relay`);
    assert.equal(places.status, 200, places.text);
    assert.deepEqual(places.json.connects, [{
      id: "mock-bot", kind: "slack", name: "Mock Bot", team: "Acme", botImage: null, teamId: "T1", preferred: true,
      places: [{ id: "C1", name: "general", kind: "channel" }, { id: "C2", name: "ops", kind: "channel", private: true }],
    }]);
    assert.equal((await ask(joined, "GET", `/threads/${thread}/relay`)).status, 404, "another workspace's chat is none of theirs");
    assert.equal((await ask(owner, "GET", `/threads/${thread}/relay/people`)).status, 400, "nowhere picked");
    const people = await ask(owner, "GET", `/threads/${thread}/relay/people?connect=mock-bot&channel=C1`);
    assert.deepEqual(people.json.people, [{ id: "U1", name: "Amy", aka: "Amy Lin" }, { id: "U2", name: "zed" }]);

    // Relayed to #general with a note mentioning Amy: posted there as the relayer, kept as the chat's agent's.
    const relayed = await ask(owner, "POST", `/threads/${thread}/relay`, { connect: "mock-bot", channel: "C1", note: "@Amy please look; mail@amy stays" });
    assert.equal(relayed.status, 200, relayed.text);
    assert.equal(relayed.json.to, "C1/1700000000.000100");
    assert.equal(relayed.json.place, "#general");
    assert.equal(relayed.json.link, "https://acme.slack.com/archives/C1/p1700000000000100");
    const posted = p0.of("/api/chat.postMessage")[0]!.form;
    assert.equal(posted.get("channel"), "C1");
    assert.match(posted.get("text")!, /^<@U9> relayed the still\.fail chat \[Plan\]\(http/);
    assert.ok(posted.get("text")!.endsWith("\n\n<@U1> please look; mail@amy stays"), posted.get("text")!);
    const there = relayed.json.thread as number;
    const key = opened.json.key as string;
    assert.deepEqual(rows("SELECT session, connect FROM thread_sessions WHERE thread = ?", there), [{ session: key, connect: "mock-bot" }]);
    assert.deepEqual(rows("SELECT surface, channel, thread_ts FROM threads WHERE id = ?", there), [{ surface: "slack:T1", channel: "C1", thread_ts: "1700000000.000100" }]);
    const opening = rows("SELECT author_kind, ts, notice FROM entries WHERE thread = ?", there)[0] as any;
    assert.equal(opening.author_kind, "station");
    assert.equal(opening.ts, "1700000000.000100");
    assert.equal(JSON.parse(opening.notice).key, "station.relay.opening");
    assert.ok(rows("SELECT text FROM entries WHERE thread = ?", thread).some((r: any) => String(r.text).startsWith("↗ Lin relayed this chat to [#general](https://acme.slack.com/archives/C1/p1700000000000100)")), "the chat it came from is told");
    assert.equal(rows("SELECT channel FROM relayed_to WHERE connect = 'mock-bot'").length, 1);
    // The notice wakes the chat's agent (no person wrote): its process starts and takes the notice as a turn's prompt.
    await given("the agent woken by the relay's notice", () => existsSync(join(out, "started")) && readdirSync(out).some((f) => f.startsWith("prompt-")), station.err);
    assert.match(readFileSync(join(out, "started"), "utf8"), /^a new \S+\n/);
    const promptFile = readdirSync(out).find((f) => f.startsWith("prompt-") && f.endsWith("-1.json"))!;
    const promptText = readFileSync(join(out, promptFile), "utf8");
    assert.ok(promptText.includes("C1/1700000000.000100"), `prompt must include target thread address: ${promptText}`);
    assert.ok(promptText.includes("<@U1> please look; mail@amy stays"), `prompt must include relay note: ${promptText}`);

    // Relayed there before: listed first. A message's link: its thread, once (even under concurrent requests).
    const again = await ask(owner, "GET", `/threads/${thread}/relay`);
    assert.equal(again.json.connects[0].places[0].id, "C1");
    assert.equal(typeof again.json.connects[0].places[0].used, "number");
    slowThread = "1700000000.000150";
    const postsBeforeRace = p0.of("/api/chat.postMessage").filter((a) => a.form.get("thread_ts") === "1700000000.000150").length;
    const [raceA, raceB] = await Promise.all([
      http(station.door, `/admin-api/threads/${thread}/relay`, { body: { link: "https://acme.slack.com/archives/C2/p1700000000000200?thread_ts=1700000000.000150" } }),
      http(station.door, `/admin-api/threads/${thread}/relay`, { body: { link: "https://acme.slack.com/archives/C2/p1700000000000200?thread_ts=1700000000.000150" } }),
    ]);
    slowThread = "";
    const raceStatuses = [raceA.status, raceB.status].sort();
    assert.deepEqual(raceStatuses, [200, 400], `concurrent relays must allow only one: ${raceA.status}/${raceB.status}`);
    const winner = raceA.status === 200 ? raceA : raceB;
    const loser = raceA.status === 400 ? raceA : raceB;
    assert.equal(winner.json.to, "C2/1700000000.000150");
    assert.equal(loser.json.error, "this chat's agent is in that thread already");
    assert.equal(p0.of("/api/chat.postMessage").filter((a) => a.form.get("thread_ts") === "1700000000.000150").length, postsBeforeRace + 1, "only one external post made under concurrency");
    const twice = await http(station.door, `/admin-api/threads/${thread}/relay`, { body: { link: "https://acme.slack.com/archives/C2/p1700000000000150" } });
    assert.equal(twice.status, 400);
    assert.equal(twice.json.error, "this chat's agent is in that thread already");
    assert.equal((await ask(owner, "POST", `/threads/${thread}/relay`, { link: "https://other.slack.com/archives/C2/p1700000000000150" })).status, 400);

    // Feishu flat normal group (threads: false, directThreads: true): relay records current conversation, and a follow-up message without parent/root reaches the original agent.
    const fc = await ask(owner, "POST", "/feishu/connects", { feishu: { appId: "cli_abc", appSecret: "good", directThreads: true }, bind: { runtime: "claude", profile: "p" } });
    assert.equal(fc.status, 200, fc.text);
    await given("Feishu worker connected to mock WS", () => feishuSockets.length >= 1, station.err);
    const sendFeishuWs = (sock: any, seq: bigint, msg: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify({
        header: { event_type: "im.message.receive_v1", tenant_key: "tk1" },
        event: { sender: { sender_type: "user", sender_id: { open_id: "ou_human" } }, message: { message_type: "text", ...msg } },
      }));
      sock.send(encodeFeishuFrame({ seqId: seq, logId: seq, service: 1, method: FEISHU_DATA, headers: [["type", "event"]], payload }));
    };
    const feiRelayed = await ask(owner, "POST", `/threads/${thread}/relay`, { connect: "fei-bot", channel: "oc_flat", note: "take over" });
    assert.equal(feiRelayed.status, 200, feiRelayed.text);
    assert.equal(feiRelayed.json.to, "oc_flat/om_open1");
    const feiThreadId = feiRelayed.json.thread as number;
    const feiThreadsFile = JSON.parse(readFileSync(join(a.data, "feishu-threads.json"), "utf8"));
    assert.equal(feiThreadsFile["fei-bot"]?.chats?.["oc_flat"], "om_open1");
    const promptsBeforeFollowup = readdirSync(out).filter((f) => f.startsWith("prompt-")).length;
    sendFeishuWs(feishuSockets[0]!, 1n, { chat_id: "oc_flat", message_id: "om_next_flat", chat_type: "group", content: JSON.stringify({ text: "follow up in flat group" }) });
    await given("flat group follow-up message routed to relayed thread and agent", () => {
      const es = rows("SELECT text FROM entries WHERE thread = ?", feiThreadId);
      return es.some((r: any) => String(r.text).includes("follow up in flat group")) &&
        readdirSync(out).filter((f) => f.startsWith("prompt-")).length > promptsBeforeFollowup;
    }, station.err);
    // Quoting an older message (root_id/parent_id set, no thread_id) in a flat group still routes to the relayed conversation.
    sendFeishuWs(feishuSockets[0]!, 2n, { chat_id: "oc_flat", message_id: "om_quote_flat", root_id: "om_old_before_relay", parent_id: "om_old_before_relay", chat_type: "group", content: JSON.stringify({ text: "quoted old msg in flat group" }) });
    await given("flat group quote-reply still routes to relayed thread", () => rows("SELECT text FROM entries WHERE thread = ?", feiThreadId).some((r: any) => String(r.text).includes("quoted old msg in flat group")), station.err);

    // @bot /new in a relayed flat group starts a NEW session and updates chats[oc_flat], rather than routing to original agent.
    sendFeishuWs(feishuSockets[0]!, 10n, {
      chat_id: "oc_flat", message_id: "om_new_cmd", chat_type: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
      content: JSON.stringify({ text: "@_user_1 /new" }),
    });
    await given("@bot /new starts new session in flat group", () => rows("SELECT key FROM sessions WHERE key = 'fei-bot:oc_flat:om_new_cmd'").length === 1, station.err);
    assert.equal(JSON.parse(readFileSync(join(a.data, "feishu-threads.json"), "utf8"))["fei-bot"]?.chats?.["oc_flat"], "om_new_cmd");
    sendFeishuWs(feishuSockets[0]!, 11n, { chat_id: "oc_flat", message_id: "om_after_new", chat_type: "group", content: JSON.stringify({ text: "after new session" }) });
    await given("post-/new message routes to new session, not old relayed session", () => {
      const r = rows("SELECT m.session FROM threads t JOIN thread_sessions m ON m.thread = t.id JOIN entries e ON e.thread = t.id WHERE e.ts = 'om_after_new'");
      return r.length === 1 && r[0].session === "fei-bot:oc_flat:om_new_cmd";
    }, station.err);

    // Rich-text `post` with embedded `at` + `/new` via station_connects::feishu_parse_message opens a new session and routes follow-up there.
    sendFeishuWs(feishuSockets[0]!, 15n, {
      chat_id: "oc_flat", message_id: "om_post_new", chat_type: "group", message_type: "post",
      content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "at", user_id: "ou_bot", user_name: "FeiBot" }, { tag: "text", text: " /new" }]] } }),
    });
    await given("rich-text post @bot /new starts new session", () => rows("SELECT key FROM sessions WHERE key = 'fei-bot:oc_flat:om_post_new'").length === 1, station.err);
    assert.equal(JSON.parse(readFileSync(join(a.data, "feishu-threads.json"), "utf8"))["fei-bot"]?.chats?.["oc_flat"], "om_post_new");
    sendFeishuWs(feishuSockets[0]!, 16n, { chat_id: "oc_flat", message_id: "om_after_post_new", chat_type: "group", content: JSON.stringify({ text: "after post new session" }) });
    await given("follow-up after rich-text post /new routes to the new session", () => {
      const r = rows("SELECT m.session FROM threads t JOIN thread_sessions m ON m.thread = t.id JOIN entries e ON e.thread = t.id WHERE e.ts = 'om_after_post_new'");
      return r.length === 1 && r[0].session === "fei-bot:oc_flat:om_post_new";
    }, station.err);

    // @someone_else (not bot open_id) in an uninitialized flat group must NOT create current or start a session.
    sendFeishuWs(feishuSockets[0]!, 12n, {
      chat_id: "oc_other_at", message_id: "om_other1", chat_type: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_someone_else" } }],
      content: JSON.stringify({ text: "@_user_1 hello" }),
    });
    // p2p on fei-bot (threads: false, directThreads: true): each p2p message opens its own distinct session.
    sendFeishuWs(feishuSockets[0]!, 13n, { chat_id: "oc_dm", message_id: "om_dm1", chat_type: "p2p", content: JSON.stringify({ text: "first dm" }) });
    sendFeishuWs(feishuSockets[0]!, 14n, { chat_id: "oc_dm", message_id: "om_dm2", chat_type: "p2p", content: JSON.stringify({ text: "second dm" }) });
    await given("p2p with directThreads:true creates distinct sessions", () =>
      rows("SELECT key FROM sessions WHERE key IN ('fei-bot:oc_dm:om_dm1', 'fei-bot:oc_dm:om_dm2')").length === 2, station.err);
    assert.equal(JSON.parse(readFileSync(join(a.data, "feishu-threads.json"), "utf8"))["fei-bot"]?.chats?.["oc_other_at"], undefined, "@other must not persist current");
    assert.equal(rows("SELECT key FROM sessions WHERE key LIKE 'fei-bot:oc_other_at:%'").length, 0, "@other must not create a session");

    // Reverse config (threads: true, directThreads: false): p2p messages stay in one session!
    const fcRev = await ask(owner, "POST", "/feishu/connects", { feishu: { appId: "cli_rev", appSecret: "good", threads: true, directThreads: false }, bind: { runtime: "claude", profile: "p" } });
    assert.equal(fcRev.status, 200, fcRev.text);
    const revId = fcRev.json.id as string;
    await given("second Feishu worker connected to mock WS", () => feishuSockets.length >= 2, station.err);
    sendFeishuWs(feishuSockets[1]!, 20n, { chat_id: "oc_dm_rev", message_id: "om_rev1", chat_type: "p2p", content: JSON.stringify({ text: "rev dm 1" }) });
    await given("first rev p2p session created", () => rows("SELECT key FROM sessions WHERE key = ?", `${revId}:oc_dm_rev:om_rev1`).length === 1, station.err);
    sendFeishuWs(feishuSockets[1]!, 21n, { chat_id: "oc_dm_rev", message_id: "om_rev2", chat_type: "p2p", content: JSON.stringify({ text: "rev dm 2" }) });
    await given("second rev p2p message routes to the SAME session", () => {
      const r = rows("SELECT m.session FROM threads t JOIN thread_sessions m ON m.thread = t.id JOIN entries e ON e.thread = t.id WHERE e.ts = 'om_rev2'");
      return r.length === 1 && r[0].session === `${revId}:oc_dm_rev:om_rev1`;
    }, station.err);

    // Missing `code` in GET /open-apis/im/v1/chats/oc_nocode must NOT be cached; next message re-fetches and caches `code: 0`.
    sendFeishuWs(feishuSockets[1]!, 22n, { chat_id: "oc_nocode", message_id: "om_nc1", thread_id: "omt_nc1", root_id: "om_nc_root", chat_type: "group", mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }], content: JSON.stringify({ text: "@_user_1 first nocode" }) });
    await given("first nocode query executed", () => noCodeCalls >= 1, station.err);
    sendFeishuWs(feishuSockets[1]!, 23n, { chat_id: "oc_nocode", message_id: "om_nc2", thread_id: "omt_nc1", root_id: "om_nc_root", chat_type: "group", mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }], content: JSON.stringify({ text: "@_user_1 second nocode" }) });
    await given("missing-code response was not cached; second call gets code:0 topic and routes to omt_nc1", () =>
      noCodeCalls >= 2 && rows("SELECT key FROM sessions WHERE key = ?", `${revId}:oc_nocode:omt_nc1`).length === 1, station.err);

    // Transient /open-apis/bot/v3/info failure during connect recovers on first group @bot message and caches bot_open_id.
    const fcRec = await ask(owner, "POST", "/feishu/connects", { feishu: { appId: "cli_recover", appSecret: "good" }, bind: { runtime: "claude", profile: "p" } });
    assert.equal(fcRec.status, 200, fcRec.text);
    const recId = fcRec.json.id as string;
    await given("third Feishu worker connected to mock WS", () => feishuSockets.length >= 3, station.err);
    const cfgPath = join(a.data, "config.json");
    const cfgJson = JSON.parse(readFileSync(cfgPath, "utf8"));
    for (const c of cfgJson.connects ?? []) {
      if (c.id === recId && c.feishu) delete c.feishu.botOpenId;
    }
    writeFileSync(cfgPath, JSON.stringify(cfgJson, null, 2));
    recFailOnce = true;
    const recSocketsBefore = feishuSockets.length;
    const reconn = await ask(owner, "POST", `/connects/${recId}/reconnect`);
    assert.equal(reconn.status, 200, reconn.text);
    await given("reconnected Feishu worker hit initial bot/v3/info failure and connected WS", () =>
      feishuSockets.length > recSocketsBefore && recBotInfoCalls >= 1, station.err);
    const recSock = feishuSockets[feishuSockets.length - 1]!;
    sendFeishuWs(recSock, 30n, {
      chat_id: "oc_rec", message_id: "om_rec1", chat_type: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_rec" } }],
      content: JSON.stringify({ text: "@_user_1 recover bot id" }),
    });
    await given("first group @bot message retries bot/v3/info, caches open_id, and starts session", () =>
      recBotInfoCalls >= 2 && rows("SELECT key FROM sessions WHERE key = ?", `${recId}:oc_rec:om_rec1`).length === 1, station.err);
    sendFeishuWs(recSock, 31n, {
      chat_id: "oc_rec", message_id: "om_rec2", chat_type: "group",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_bot_rec" } }],
      content: JSON.stringify({ text: "@_user_1 follow up cached" }),
    });
    await given("second group message uses cached bot_open_id without extra bot/v3/info call", () =>
      rows("SELECT ts FROM entries WHERE ts = 'om_rec2'").length === 1, station.err);
    assert.equal(recBotInfoCalls, 2, "bot_open_id cached after recovery");

    // Relaying FROM an existing Feishu topic (`omt_`): resolves root message and replies with reply_in_thread: true (never `/messages/omt_.../reply`).
    const topicDb = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    topicDb.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(9001,'feishu:tk1','oc_topic','omt_topic1','Topic Chat',1)").run();
    topicDb.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(9001,?,'fei-bot',1)").run(key);
    topicDb.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(9002,'feishu:tk1','oc_topic','omt_fail','Fail Topic',1)").run();
    topicDb.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(9002,?,'fei-bot',1)").run(key);
    topicDb.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(9003,'feishu:tk1','oc_topic','omt_topic_ws','Topic WS',1)").run();
    topicDb.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(9003,?,'fei-bot',1)").run(key);
    topicDb.close();
    // Worker entry check: a message in a `chat_mode: "topic"` group with `thread_id: "omt_topic_ws"` routes to topic 9003 and records its root.
    const topicInbound = Buffer.from(JSON.stringify({
      header: { event_type: "im.message.receive_v1", tenant_key: "tk1" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_human" } },
        message: { chat_id: "oc_topic", message_id: "om_in_topic", thread_id: "omt_topic_ws", root_id: "om_ws_root", chat_type: "group", message_type: "text", content: JSON.stringify({ text: "hello in chat_mode topic" }) },
      },
    }));
    feishuSockets[0]!.send(encodeFeishuFrame({ seqId: 3n, logId: 3n, service: 1, method: FEISHU_DATA, headers: [["type", "event"]], payload: topicInbound }));
    await given("chat_mode:topic message routed by omt_ topic id", () => rows("SELECT text FROM entries WHERE thread = 9003").some((r: any) => String(r.text).includes("hello in chat_mode topic")), station.err);
    const feiThreadsAfterTopic = JSON.parse(readFileSync(join(a.data, "feishu-threads.json"), "utf8"));
    assert.equal(feiThreadsAfterTopic["fei-bot"]?.topics?.["omt_topic_ws"], "om_ws_root");
    const fromTopic = await ask(owner, "POST", "/threads/9001/relay", { connect: "mock-bot", channel: "C1" });
    assert.equal(fromTopic.status, 200, fromTopic.text);
    assert.equal(p0.of("/open-apis/im/v1/messages/omt_topic1/reply").length, 0, "must never treat omt_ topic ID as message ID");
    const topicReplies = p0.of("/open-apis/im/v1/messages/om_topic_root1/reply");
    assert.equal(topicReplies.length, 1, "must reply to resolved root message");
    assert.equal(topicReplies[0]!.json?.reply_in_thread, true, "must pass reply_in_thread: true");
    assert.equal(rows("SELECT ts FROM entries WHERE thread = 9001 AND ts = 'om_reply_back1'").length, 1, "origin entry kept when reply succeeded");

    // When origin post-back fails, relay still succeeds and does not insert a phantom origin entry.
    const fromFailTopic = await ask(owner, "POST", "/threads/9002/relay", { connect: "mock-bot", channel: "C1" });
    assert.equal(fromFailTopic.status, 200, fromFailTopic.text);
    assert.equal(rows("SELECT ts FROM entries WHERE thread = 9002").length, 0, "no phantom origin entry when reply failed");
  } finally {
    for (const ep of eps) ep.close?.();
    await station.stop();
  }
});
