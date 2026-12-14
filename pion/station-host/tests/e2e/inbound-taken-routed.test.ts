// A platform's message is answered only once it is kept: by the sessions actor here, or by the station its thread's
// chat runs on, as Node's `take` answers after `receive`'s turn (workspace.ts `inTurn`, `forward` awaited inside). A
// thread's first station is pinned and marked before it is handed the first message (connect_route_intents.pion), so
// a station killed while the hand-off is under way leaves the next process to hand the message given again to that
// same station, never another. The other stations are played by the test on loopback iroh
// (blackbox-http-vault-elsewhere-peers.test.ts), their `connect.event` answers held or chosen; Feishu and Slack are
// stand-ins (STILLFAIL_FEISHU_API, STILLFAIL_SLACK_API).
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import wsPkg from "../../../../station/node_modules/ws/index.js";
import { makeGrantKeysAndSigner } from "./member-door.ts";
import { feishu, of, played, type Played } from "./inbound-taken-harness.ts";
import { closers, stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, cloudJson, type Launched } from "./fault-replica-retire-harness.ts";
const { WebSocketServer } = wsPkg;

setupRetireHarness();

/// Station a of w1 with a Feishu connect `fei-bot` (`extra`: how it starts chats), the played stations its peers: the
/// group's conversation is `om_root`, and `pinned`, where given, is the station its chat runs on already.
async function rig(names: [string, number][], extra: Record<string, unknown>) {
  const others: Played[] = [];
  for (const [name, turns] of names) others.push(await played(closers, name, turns));
  const fs = await feishu(closers);
  const { grantKeys } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [{ id: "fei-bot", kind: "feishu", name: "Fei Bot", workspace: "w1", enabled: true, ...extra, feishu: { appId: "cli_abc", appSecret: "good" }, bind: { runtime: "claude", profile: "p" } }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, ...others.map((o, i) => ({ id: o.id, name: names[i]![0], ips: [o.addr] }))];
  for (const o of others) o.peers.push(...peers.filter((x) => x.id !== o.id));
  const p = await plane(() => ({ workspace: "w1", workspace_name: "团队", name: "a", peers, grant_keys: grantKeys }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "a", peers, grantKeys });
  writeFileSync(join(a.data, "feishu-threads.json"), JSON.stringify({ "fei-bot": { chats: { oc_g: "om_root" } } }));
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_FEISHU_API: fs.origin };
  const up = async (): Promise<Launched> => {
    const before = fs.sockets.length;
    const station = await launch(a.data, a.app, env);
    const port = await given("a's mesh listening", () => station.meshPort(), station.err);
    peers[0]!.ips = [`127.0.0.1:${port}`];
    for (const o of others) { const me = o.peers.find((x) => x.id === a.id); if (me) me.ips = [`127.0.0.1:${port}`]; }
    p.push();
    await given("a online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    await given("the connect's socket", () => fs.sockets.length > before, station.err);
    return station;
  };
  const db = (sql: string, ...params: string[]) => {
    const d = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try { return d.prepare(sql).all(...params) as any[]; } finally { d.close(); }
  };
  const pin = (station: string) => db("INSERT OR REPLACE INTO connect_threads (connect, channel, thread_ts, station) VALUES ('fei-bot', 'oc_g', 'om_root', ?)", station);
  const pinned = () => (db("SELECT station FROM connect_threads WHERE connect='fei-bot' AND channel='oc_g' AND thread_ts='om_root'")[0]?.station as string | undefined) ?? "";
  const marked = () => {
    const has = db("SELECT name FROM sqlite_master WHERE type='table' AND name='connect_route_intents'").length > 0;
    return has ? ((db("SELECT station FROM connect_route_intents WHERE connect='fei-bot' AND channel='oc_g' AND thread_ts='om_root'")[0]?.station as string | undefined) ?? "") : "";
  };
  return { a, others, fs, up, pin, pinned, marked };
}

// Feishu's reader waits for the station's word on one message at a time (INBOUND_TAKEN_MS), then reads the next,
// saying so of one it gave up on.
const gaveUp = (station: Launched, id: string) => station.said().includes(`not kept in time; Feishu gives it again: ${id}`);

test("a thread's first mention is pinned and marked before its station is handed it; killed meanwhile, the next process hands it again to that station alone", { skip, timeout: 120000 }, async () => {
  const r = await rig([["b", 0], ["c", 5]], { autoStation: true });
  const [b, c] = r.others as [Played, Played];
  b.hold = true;
  let station = await r.up();
  r.fs.send(1n, "om_m1");
  await given("the first mention handed to b (the less busy)", () => b.gates.length === 1, station.err);
  // (pinned and marked as b before b was handed it, read while b holds its answer)
  assert.equal(r.pinned(), b.id, "pinned before the hand-off");
  assert.equal(r.marked(), b.id, "marked not yet taken before the hand-off");
  assert.equal(r.fs.answered.has("1"), false, "answered before b took it");
  await station.kill();
  b.gates.shift()!();
  station = await r.up();
  // Feishu gives it again: handed to b again (which keeps it once by its ts), never to c, and answered once b took it.
  r.fs.send(2n, "om_m1");
  await given("given again: handed to b", () => b.gates.length === 1, station.err);
  assert.equal(r.fs.answered.has("2"), false, "answered before b took it");
  b.gates.shift()!();
  await given("given again: answered once b took it", () => r.fs.answered.has("2"), station.err);
  assert.equal(of(c.arrived, "om_m1"), 0, "never handed to c");
  assert.equal(of(b.arrived, "om_m1"), 2, "handed to b, once by each process");
  await given("b's taking kept the pin, its mark let go", () => r.marked() === "" || null, station.err);
  assert.equal(r.pinned(), b.id);
  // The thread's next message goes to b.
  b.hold = false;
  r.fs.send(3n, "om_m3");
  await given("the next message answered", () => r.fs.answered.has("3"), station.err);
  assert.equal(of(b.handed, "om_m3"), 1);
  assert.equal(of(c.arrived, "om_m3"), 0);
  await station.stop();
});

test("a thread's station answering `delivered: true` or `delivered: false` has the message: answered, no notice; one refusing it is not answered, its notice told", { skip, timeout: 120000 }, async () => {
  const r = await rig([["b", 0]], {});
  const [b] = r.others as [Played];
  b.answer = (req: any) => {
    const ts = String(req?.event?.message?.ts ?? "");
    if (ts === "om_t3") throw new Error("connect.event refused: not this station's");
    return { delivered: ts !== "om_t2" };
  };
  const station = await r.up();
  r.pin(b.id);
  r.fs.send(1n, "om_t1");
  await given("delivered: answered", () => r.fs.answered.has("1"), station.err);
  r.fs.send(2n, "om_t2");
  await given("delivered false (no agent woken there): answered all the same", () => r.fs.answered.has("2"), station.err);
  assert.equal(r.fs.posts(), 0, "no notice of a station away for an answer");
  r.fs.send(3n, "om_t3");
  await given("refused: not answered, so Feishu gives it again", () => gaveUp(station, "om_t3"), station.err);
  assert.equal(r.fs.answered.has("3"), false);
  await given("the station away told in the thread", () => r.fs.posts() >= 1 || null, station.err);
  assert.equal(r.pinned(), b.id, "a kept pin stays as it was");
  await station.stop();
});

test("a message quoting one not kept, waiting behind its thread's route, is handed on with the quoted message's words", { skip, timeout: 120000 }, async () => {
  const r = await rig([["b", 0]], {});
  const [b] = r.others as [Played];
  b.hold = true;
  r.fs.said["/open-apis/im/v1/messages/om_parent"] = () => ({ code: 0, data: { items: [{ msg_type: "text", body: { content: JSON.stringify({ text: "the words quoted" }) }, sender: { sender_type: "user", id: "ou_other" } }] } });
  const station = await r.up();
  r.pin(b.id);
  r.fs.send(1n, "om_q1");
  await given("the first handed to b", () => b.gates.length === 1, station.err);
  await given("the reader gave up on the first", () => gaveUp(station, "om_q1"), station.err);
  r.fs.send(2n, "om_q2", "om_parent");
  await given("the quoted message asked of Feishu", () => r.fs.asked.some((x) => x.path === "/open-apis/im/v1/messages/om_parent") || null, station.err);
  await given("the second waited behind the first's route", () => gaveUp(station, "om_q2"), station.err);
  assert.equal(of(b.arrived, "om_q2"), 0, "handed on while it waits");
  b.gates.shift()!();
  await given("the second handed to b once the first's route settled", () => b.gates.length === 1, station.err);
  b.gates.shift()!();
  await given("b took the second", () => of(b.handed, "om_q2") === 1, station.err);
  const second = JSON.parse(b.handed.find((x) => x.includes("om_q2"))!);
  assert.equal(second.event?.message?.quoted, "om_parent");
  assert.equal(second.event?.message?.quotedText, "the words quoted", "the quoted message's words kept while it waited");
  await station.stop();
});

test("a message waiting behind its thread's route to another station is answered only once that station took it; stopped meanwhile, it is handed there once when given again", { skip, timeout: 120000 }, async () => {
  const r = await rig([["b", 0]], {});
  const [b] = r.others as [Played];
  b.hold = true;
  let station = await r.up();
  r.pin(b.id);
  const letOneGo = () => b.gates.shift()?.();
  // 1. Behind the first, still under way to b: the second waits unanswered; once the first's route settles it is
  // handed to b in turn.
  r.fs.send(1n, "om_m1");
  await given("the first handed to b", () => b.gates.length === 1, station.err);
  assert.equal(r.fs.answered.has("1"), false, "the first answered before b took it");
  await given("the reader gave up on the first", () => gaveUp(station, "om_m1"), station.err);
  r.fs.send(2n, "om_m2");
  await given("the reader gave up on the second, which waited behind the first's route", () => gaveUp(station, "om_m2"), station.err);
  assert.equal(r.fs.answered.has("2"), false, "answered while it waits behind its thread's route");
  assert.equal(of(b.handed, "om_m2"), 0);
  letOneGo();
  await given("the second handed to b once the first's route settled", () => b.gates.length === 1, station.err);
  letOneGo();
  await given("b took the second", () => of(b.handed, "om_m2") === 1, station.err);
  // Feishu gives the second again (never answered): handed to b once more, answered as b takes it.
  r.fs.send(3n, "om_m2");
  await given("given again: handed to b", () => b.gates.length === 1, station.err);
  assert.equal(r.fs.answered.has("3"), false, "answered before b took it");
  letOneGo();
  await given("given again: answered once b took it", () => r.fs.answered.has("3"), station.err);
  // 2. Stopped while one waits behind its thread's route: never answered, never handed; given again to the next
  // station, handed to b once and answered.
  r.fs.send(4n, "om_m4");
  await given("the fourth handed to b", () => b.gates.length === 1, station.err);
  await given("the reader gave up on the fourth", () => gaveUp(station, "om_m4"), station.err);
  r.fs.send(5n, "om_m5");
  await given("the fifth waited behind the fourth's route", () => gaveUp(station, "om_m5"), station.err);
  await station.stop();
  while (b.gates.length > 0) letOneGo();
  assert.equal(r.fs.answered.has("5"), false, "answered though never handed on");
  assert.equal(of(b.handed, "om_m5"), 0);
  station = await r.up();
  r.fs.send(6n, "om_m5");
  await given("given again: handed to b", () => b.gates.length === 1, station.err);
  assert.equal(r.fs.answered.has("6"), false, "answered before b took it");
  letOneGo();
  await given("given again: answered once b took it", () => r.fs.answered.has("6"), station.err);
  assert.equal(of(b.handed, "om_m5"), 1, "handed to b once");
  await station.stop();
});

test("a message quoting one whose fetch is under way is answered only once kept here; given again, it is kept once", { skip, timeout: 120000 }, async () => {
  const r = await rig([], {});
  r.fs.said["/open-apis/im/v1/messages/om_parent"] = () => ({ code: 0, data: { items: [{ msg_type: "text", body: { content: JSON.stringify({ text: "the words quoted" }) }, sender: { sender_type: "user", id: "ou_other" } }] } });
  r.fs.held["/open-apis/im/v1/messages/om_parent"] = [];
  const station = await r.up();
  const kept = () => {
    const d = new DatabaseSync(join(r.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try { return (d.prepare("SELECT COUNT(*) AS n FROM entries WHERE ts = ?").get("om_l1") as { n: number }).n; } finally { d.close(); }
  };
  r.fs.send(1n, "om_l1", "om_parent");
  await given("the quoted message asked of Feishu", () => (r.fs.held["/open-apis/im/v1/messages/om_parent"]?.length ?? 0) === 1 || null, station.err);
  await given("the reader gave up on it while the quoted message is fetched", () => gaveUp(station, "om_l1"), station.err);
  assert.equal(r.fs.answered.has("1"), false, "answered before it was kept");
  assert.equal(kept(), 0);
  const waiting = r.fs.held["/open-apis/im/v1/messages/om_parent"] ?? [];
  r.fs.held["/open-apis/im/v1/messages/om_parent"] = undefined;
  for (const g of waiting.splice(0)) g();
  await given("kept once its quote came", () => kept() === 1 || null, station.err);
  r.fs.send(2n, "om_l1", "om_parent");
  await given("given again: answered", () => r.fs.answered.has("2"), station.err);
  assert.equal(kept(), 1, "kept once");
  await station.stop();
});

// slack/surface.ts answers an envelope only once its handler put the message in the store: one the sessions actor did
// not take in while the reader waited is never answered, so Slack gives it again, and the next station keeps it once
// and gives it to its chat once.
test("a Slack message the sessions actor did not take while the reader waited is not acknowledged; given again to the next station, it is kept once and its chat gets it once", { skip, timeout: 120000 }, async () => {
  const acked: string[] = [];
  const asked: string[] = [];
  const sockets: any[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const slackServer = createServer((req, res) => {
    const url = req.url ?? "";
    asked.push(url);
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("apps.connections.open")) return res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${(slackServer.address() as AddressInfo).port}/socket-mode` }));
      if (url.includes("auth.test")) return res.end(JSON.stringify({ ok: true, user_id: "U_BOT", bot_id: "B_BOT", team_id: "T_TEAM", user: "stillfail-bot" }));
      if (url.includes("users.info")) return res.end(JSON.stringify({ ok: true, user: { id: "U_ALICE", name: "alice", real_name: "Alice", profile: { display_name: "Alice", email: "alice@example.com" } } }));
      if (url.includes("chat.postMessage")) return res.end(JSON.stringify({ ok: true, ts: "1700000002.000200", channel: "C123" }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  slackServer.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws: any) => {
      sockets.push(ws);
      ws.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: "A1" } }));
      ws.on("message", (raw: Buffer) => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.envelope_id) acked.push(msg.envelope_id);
        } catch {}
      });
    });
  });
  await new Promise<void>((r) => slackServer.listen(0, "127.0.0.1", r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); slackServer.closeAllConnections(); slackServer.close(); });
  const envelope = JSON.stringify({
    envelope_id: "env-held-1",
    type: "events_api",
    accepts_response_payload: false,
    payload: {
      type: "event_callback",
      team_id: "T_TEAM",
      // (a file to look up: the reader asks Slack of it as it takes the message, which says the message was heard)
      event: { type: "app_mention", user: "U_ALICE", text: "<@U_BOT> kept across a stop", ts: "1700000002.000100", channel: "C123", event_ts: "1700000002.000100", files: [{ id: "F_HELD", file_access: "check_file_info" }] },
    },
  });
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [{
      id: "held-slack", kind: "slack", name: "Held Slack", workspace: "w1", enabled: true,
      slack: { appToken: "xapp-1-held-app-token", botToken: "xoxb-held-bot-token" },
      bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
    }],
  });
  const { grantKeys } = makeGrantKeysAndSigner();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "a", peers, grantKeys });
  const fakeOut = fresh("out");
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fakeOut, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: `http://127.0.0.1:${(slackServer.address() as AddressInfo).port}/api` };
  const kept = () => {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try { return (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE ts = ?").get("1700000002.000100") as { n: number }).n; } finally { db.close(); }
  };
  const prompts = () => readdirSync(fakeOut).filter((f) => f.startsWith("prompt-") && f.endsWith(".json")).map((f) => readFileSync(join(fakeOut, f), "utf8")).filter((t) => t.includes("kept across a stop"));
  // 1. The actor stands still before it takes the message in: heard (its file asked of Slack as the reader takes it),
  // and the station stopped while the reader waits for the actor's word, so it is never acknowledged.
  const held = await launch(a.data, a.app, { ...env, STILLFAIL_TEST_SESSIONS_INBOUND_STALL_MS: "3000" });
  await given("socket mode connected", () => sockets.length === 1, held.err);
  const before = asked.length;
  sockets[0].send(envelope);
  await given("the message heard (its file asked of Slack)", () => asked.slice(before).some((u) => u.includes("files.info")) || null, held.err);
  await held.stop();
  assert.deepEqual(acked, [], "never acknowledged: the actor did not take it while the reader waited");
  // 2. The next station: Slack gives it again; acknowledged, kept once, its chat given it once.
  const next = await launch(a.data, a.app, env);
  await given("socket mode connected again", () => sockets.length === 2, next.err);
  sockets[1].send(envelope);
  await given("acknowledged now", () => acked.includes("env-held-1"), next.err);
  assert.equal(kept(), 1, "kept once");
  await given("its chat given it", () => prompts().length === 1, next.err);
  assert.equal(prompts().length, 1, "given once");
  await next.stop();
});
