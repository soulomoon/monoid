// A connect is its workspace's (connects/remote.ts, connects/workspace.ts): it runs on one station, and its chats on any
// station of the workspace. Two stations here, H (the connect's) and S, over a transport of the test's that carries
// what the mesh does (a JSON head, bytes after it).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { type Inbox, NoLink, PeerBus, Refused, bytesOf, withBytes } from "../src/mesh/bus.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, PeerGone, PeerStopped, STOPPING, peerCall, servePeer } from "../src/mesh/peer.ts";
import type { Connection, Endpoint } from "../src/mesh/native.ts";
import { WorkspaceConnects, fingerprint, heldOf, mayHaveTaken, nextEpoch } from "../src/connects/workspace.ts";
import { memoryMesh } from "./memory-mesh.ts";
import { connectEdits } from "../src/api/routes/connects.ts";
import { overview } from "../src/api/overview.ts";
import { configure } from "../src/sessions/lifecycle.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { type Hub, sessionKey } from "../src/sessions/hub.ts";
import type { ChatSurface } from "../src/sessions/chat.ts";
import { FeishuSurface } from "../src/feishu/surface.ts";
import { FeishuThreads } from "../src/feishu/threads.ts";
import { feishuTools } from "../src/feishu/tool.ts";
import { FeishuClient } from "../src/feishu/web.ts";
import { FakeFeishu, RawAnswer } from "./feishu-fake.ts";
import { Rig, message, reply, settle } from "./hub-fakes.ts";

type Json = any;

const H = "aaaa1111";
const S = "bbbb2222";
const roster = [
  { id: H, name: "laptop" },
  { id: S, name: "desktop" },
];

/// What crosses the mesh: its JSON (a copy, as a stream's head is), and the bytes after it as they are.
function across(v: Json): Json {
  const bytes = bytesOf(v);
  const copy = JSON.parse(JSON.stringify(v));
  return bytes === null ? copy : withBytes(copy, bytes);
}

type Station = {
  rig: Rig; bus: PeerBus; connects: WorkspaceConnects; up: boolean; restart(): void; local: Map<string, ChatSurface>; threads: FeishuThreads;
  /// The Feishu connects stopped to move (feishu/index.ts `pause`), what was asked of them in order, and what a case
  /// does as they are stopped or read.
  paused: Set<string>; log: string[]; hooks: { pause?: (id: string) => Promise<void>; snapshot?: (id: string) => Json };
};

/// Two stations of workspace "ws", each a hub of its own whose connects are config.json's and the other's it was told
/// of; H has the Slack connect `cl`.
function workspace(o: { more?: Json[] } = {}): { h: Station; s: Station; close(): Promise<void> } {
  const stations = new Map<string, Station>();
  const make = (id: string): Station => {
    const rig = new Rig({ place: { workspace: "ws", station: id } });
    const station = { rig, up: true } as Station;
    station.threads = new FeishuThreads(join(rig.dir, "feishu-threads.json"));
    station.paused = new Set();
    station.log = [];
    station.hooks = {};
    const wire = () => {
      const bus = new PeerBus({ sleep: async () => {} });
      bus.attach(async (to, ws, request) => {
        const there = stations.get(to);
        if (there === undefined || !there.up || !station.up) throw new Error("station unreachable");
        const answer = across(await there.bus.handle(ws ?? "ws", id, across(request)));
        // (stopped as it answered: the answer lost)
        if (!there.up) throw new Error("station unreachable");
        return answer;
      });
      station.bus = bus;
      station.connects = new WorkspaceConnects({
        data: rig.dir,
        hub: () => rig.hub,
        store: rig.store,
        config: { raw: () => rig.raw, updateSoon: async (f) => f(rig.raw) },
        bus,
        here: () => id,
        home: () => "ws",
        stations: (ws) => (ws === "ws" ? [...roster, ...(o.more ?? [])] : []),
        names: () => null,
        feishuThreads: {
          snapshot: (c) => (station.log.push(`snapshot ${c}`), station.hooks.snapshot !== undefined ? station.hooks.snapshot(c) : station.threads.snapshot(c)),
          import: (c, snap) => station.threads.importSnapshot(c, snap),
          drop: (c) => station.threads.drop(c),
          pause: async (c) => {
            station.log.push(`pause ${c}`);
            await station.hooks.pause?.(c);
            station.paused.add(c);
          },
          resume: async (c) => {
            station.paused.delete(c);
            station.log.push(`resume ${c}`);
          },
        },
      });
    };
    // (started again: a new bus and connects over the same data and config.json; what was under way in memory gone)
    station.restart = () => {
      station.up = true;
      wire();
    };
    const config = () => {
      const read = hubConfig(rig.raw, rig.dir);
      read.connects.push(...station.connects.remote.connects());
      return read;
    };
    Object.defineProperty(rig, "config", { get: config, configurable: true });
    const local = new Map<string, ChatSurface>([["cl", rig.chat], ["gpt", rig.gptChat], ["team", rig.teamChat]]);
    station.local = local;
    rig.hub = rig.newHub({ chats: (c) => (rig.raw.connects.some((e: Json) => e.id === c) ? local.get(c) : undefined) ?? station.connects.remote.surface(c) });
    wire();
    stations.set(id, station);
    return station;
  };
  const h = make(H);
  const s = make(S);
  // S runs no connect of its own: `cl` is H's.
  s.rig.raw.connects = [];
  return { h, s, close: async () => (await h.rig.close(), await s.rig.close()) };
}

test("a new conversation of a connect that names another station runs there; what follows in its thread goes there too, and what its agent says goes out through the connect", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> look at the build" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  const id = `cl@${H}`;
  const key = sessionKey(id, first.channel, first.threadTs);
  assert.ok(s.rig.store.getSession(key), "the session is S's");
  assert.equal(h.rig.store.threadAt("slack:T1", first.channel, first.threadTs), null, "H keeps no thread of it");
  assert.equal(h.rig.store.connectThreadStation("cl", first.channel, first.threadTs), S);
  // Its runtime and model are the connect's; no profile of H's.
  assert.deepEqual([s.rig.session(key).runtime, s.rig.session(key).connect], ["claude", id]);

  // A reply that does not mention the bot: S's session hears it all the same.
  await h.connects.receive("cl", { type: "message", message: reply(first, "1700.9", "and the tests", { addressed: false }) });
  await settle();
  const thread = s.rig.store.threadAt("slack:T1", first.channel, first.threadTs)!;
  assert.deepEqual(s.rig.said(thread.id).map((m) => m.text), ["<@UBOT> look at the build", "and the tests"]);

  // What the agent says, and a file with it, are posted by H's bot.
  s.rig.claude.last().reads();
  const file = join(s.rig.dir, "report.txt");
  writeFileSync(file, "all green");
  const answer = await s.rig.call(key, "chat_post", { to: `${first.channel}/${first.threadTs}`, text: "done", files: [file] });
  assert.ok(answer.startsWith("Posted"), answer);
  assert.equal(h.rig.chat.lastText(), "done");
  assert.deepEqual(h.rig.chat.files.at(-1), ["report.txt"]);
  assert.deepEqual(readdirSync(join(h.rig.dir, "run", "connect-uploads")), [], "the file is not kept after it is posted");
  // The bot S's hub knows is H's bot.
  assert.equal(s.rig.hub.chatOf(id)?.botUserId(), "UBOT");
  await close();
});

test("slack_api posting through a connect that runs on another station: what is said in the thread it starts or posts in comes back to its chat; a thread a chat there has stays there", async () => {
  const { h, s, close } = workspace();
  const here = message({ text: "<@UBOT> stay on H" });
  await h.connects.receive("cl", { type: "message", message: here });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> tell the channel" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  const key = sessionKey(`cl@${H}`, first.channel, first.threadTs);
  assert.ok(s.rig.store.getSession(key), "the session is S's");

  // A new message from S's chat: its thread is that chat's, on S's side and on H's.
  h.rig.chat.answers.set("chat.postMessage", { ok: true, ts: "7777.1" });
  await s.rig.call(key, "slack_api", { method: "chat.postMessage", params: { channel: "C2", text: "a new topic" } });
  assert.equal(h.rig.store.connectThreadStation("cl", "C2", "7777.1"), S);
  // A reply in it that does not mention the bot reaches S's chat.
  await h.connects.receive("cl", { type: "message", message: message({ channel: "C2", threadTs: "7777.1", ts: "7777.2", text: "what do you think", addressed: false }) });
  await settle();
  const started = s.rig.thread("C2", "7777.1");
  assert.deepEqual(s.rig.said(started.id).map((m) => m.text), ["a new topic", "what do you think"]);
  assert.equal(h.rig.store.threadAt("slack:T1", "C2", "7777.1"), null, "H keeps no thread of it");

  // A reply in a thread nobody's chat has: it is S's chat's too.
  h.rig.chat.answers.set("chat.postMessage", { ok: true, ts: "7779.2" });
  await s.rig.call(key, "slack_api", { method: "chat.postMessage", params: { channel: "C3", thread_ts: "7779.1", text: "joining in" } });
  assert.equal(h.rig.store.connectThreadStation("cl", "C3", "7779.1"), S);
  // A direct message begun by a person's id: routed by the channel Slack opened, where their replies come.
  h.rig.chat.answers.set("chat.postMessage", { ok: true, ts: "7780.1", channel: "D5" });
  await s.rig.call(key, "slack_api", { method: "chat.postMessage", params: { channel: "U5", text: "a word in private" } });
  assert.equal(h.rig.store.connectThreadStation("cl", "D5", "7780.1"), S);
  assert.ok(s.rig.thread("D5", "7780.1"), "S's chat is in the direct message's thread");

  // A thread routed to a third station already stays there.
  h.rig.store.setConnectThreadStation("cl", "C4", "7781.1", "cccc3333");
  h.rig.chat.answers.set("chat.postMessage", { ok: true, ts: "7781.2" });
  await s.rig.call(key, "slack_api", { method: "chat.postMessage", params: { channel: "C4", thread_ts: "7781.1", text: "and me" } });
  assert.equal(h.rig.store.connectThreadStation("cl", "C4", "7781.1"), "cccc3333");

  // A reply S's chat posts in a thread H's own chat has: that thread stays H's, and what follows there goes to H's chat.
  h.rig.chat.answers.set("chat.postMessage", { ok: true, ts: "7778.1" });
  await s.rig.call(key, "slack_api", { method: "chat.postMessage", params: { channel: here.channel, thread_ts: here.threadTs, text: "from S" } });
  assert.equal(h.rig.store.connectThreadStation("cl", here.channel, here.threadTs), null);
  await h.connects.receive("cl", { type: "message", message: reply(here, "7778.2", "still yours, H", { addressed: false }) });
  await settle();
  assert.ok(h.rig.said(h.rig.thread(here.channel, here.threadTs).id).some((m) => m.text === "still yours, H"));
  assert.ok(!s.rig.said(s.rig.thread(here.channel, here.threadTs).id).some((m) => m.text === "still yours, H"), "not S's chat");
  await close();
});

test("feishu_api of a chat whose Feishu connect runs on another station: its JSON with and without to=, and a message's image saved in that chat's own uploads", async () => {
  const { h, s, close } = workspace();
  const fake = await FakeFeishu.start();
  const surface = new FeishuSurface({
    connect: "fs", appId: "cli_test", appSecret: "s", domain: "feishu",
    threads: new FeishuThreads(join(h.rig.dir, "threads.json")),
    client: new FeishuClient("cli_test", "s", "feishu", fake.base),
  });
  try {
    h.rig.raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" }, station: S });
    h.local.set("fs", surface);
    await h.connects.receive("fs", { type: "message", message: { channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 帮忙", addressed: true } });
    await settle();
    const key = sessionKey(`fs@${H}`, "oc_g", "om_a");
    assert.ok(s.rig.store.getSession(key), "the session is S's");
    // S has no Feishu connect of its own: the one it knows is H's.
    const tool = feishuTools(() => s.rig.hub, (id) => s.rig.raw.connects.some((c: Json) => c.id === id && c.kind === "feishu"))[0]!;

    fake.answer("GET /open-apis/im/v1/chats/oc_g", { code: 0, data: { name: "团队" } });
    assert.deepEqual(JSON.parse(await tool.run(key, { method: "GET /open-apis/im/v1/chats/oc_g" })), { code: 0, data: { name: "团队" } });
    fake.answer("GET /open-apis/im/v1/messages", { code: 0, data: { items: [] } });
    assert.deepEqual(JSON.parse(await tool.run(key, { method: "GET /open-apis/im/v1/messages", to: "oc_g/om_a" })), { code: 0, data: { items: [] } });

    const resource = "/open-apis/im/v1/messages/om_other/resources/file_key";
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x80, 0xfe]);
    fake.answer(`GET ${resource}`, new RawAnswer(bytes, { "content-type": "image/jpeg", "content-disposition": 'attachment; filename="photo.jpg"' }));
    const saved = JSON.parse(await tool.run(key, { method: `GET ${resource}`, params: { type: "image" } }));
    assert.equal(dirname(saved.path), join(s.rig.session(key).workspace, "uploads"));
    assert.deepEqual({ content_type: saved.content_type, size: saved.size }, { content_type: "image/jpeg", size: bytes.length });
    assert.deepEqual(await readFile(saved.path), bytes);
    assert.deepEqual(fake.calls("GET", resource).map((c) => c.query), [{ type: "image" }]);
  } finally {
    await close();
    await surface.stop();
    await fake.close();
  }
});

test("chat_post to a Feishu chat_id from a chat whose Feishu connect runs on another station: its file and card go through that station, which keeps no file after and routes the new thread's messages back here (FB-43)", async () => {
  const { h, s, close } = workspace();
  const fake = await FakeFeishu.start();
  const surface = new FeishuSurface({
    connect: "fs", appId: "cli_test", appSecret: "s", domain: "feishu",
    threads: new FeishuThreads(join(h.rig.dir, "threads.json")),
    client: new FeishuClient("cli_test", "s", "feishu", fake.base),
  });
  try {
    h.rig.raw.connects.push({ id: "fs", kind: "feishu", feishu: { appId: "cli_test", appSecret: "s" }, bind: { runtime: "claude" }, station: S });
    h.local.set("fs", surface);
    await h.connects.receive("fs", { type: "message", message: { channel: "oc_g", threadTs: "om_a", ts: "om_a", user: "ou_ada", text: "@Bot 建个群", addressed: true } });
    await settle();
    const id = `fs@${H}`;
    const key = sessionKey(id, "oc_g", "om_a");
    assert.ok(s.rig.store.getSession(key), "the session is S's");
    s.rig.claude.last().reads();
    const file = join(s.rig.dir, "report.pdf");
    writeFileSync(file, "pdf");
    const answer = await s.rig.call(key, "chat_post", { to: "oc_remote", text: "选哪个", files: [file], card: { type: "options", options: [{ label: "A" }, { label: "B" }] }, kind: "need_human", need: "选 A 或 B" });
    const ts = /^Posted to oc_remote\/(om_bot\d+) \(now one of your conversations\), and recorded state need_human\./.exec(answer)?.[1];
    assert.ok(ts, answer);
    // H's bot posted it: the file uploaded there first, the card first in the chat, its buttons answering in the thread.
    assert.deepEqual(fake.calls("POST", /^\/open-apis\/im\/v1\/(files|messages)$/).map((c) => [c.path, c.body.msg_type ?? c.body.file_type]), [
      ["/open-apis/im/v1/files", "pdf"],
      ["/open-apis/im/v1/messages", "interactive"],
      ["/open-apis/im/v1/messages", "file"],
    ]);
    assert.equal(JSON.parse(fake.calls("PATCH", `/open-apis/im/v1/messages/${ts}`)[0]!.body.content).body.elements.find((e: Json) => e.tag === "button").behaviors[0].value.t, ts);
    assert.deepEqual(readdirSync(join(h.rig.dir, "run", "connect-uploads")), [], "the file is not kept after it is posted");
    // The thread is S's: H routes what is said in it there.
    assert.equal(h.rig.store.connectThreadStation("fs", "oc_remote", ts!), S);
    const thread = s.rig.store.threadAt(s.rig.hub.surface(id), "oc_remote", ts!)!;
    assert.equal(s.rig.store.sessionThread(key, "oc_remote", ts!)?.connect, id);
    await h.connects.receive("fs", { type: "message", message: { channel: "oc_remote", threadTs: ts!, ts: "om_y", user: "ou_ada", text: "收到", addressed: false } });
    await settle();
    assert.deepEqual(s.rig.said(thread.id).map((m) => m.text), ["选哪个", "收到"]);
    assert.equal(h.rig.store.threadAt(h.rig.hub.surface("fs"), "oc_remote", ts!), null, "H keeps no thread of it");
    // H as a station from before describes it (no beginPost): files or a card are refused before anything is asked of
    // H; words alone go, and S routes the thread it began to itself with connect.route.
    const was = s.connects.describedFor(id)!;
    const { beginPost: _given, ...old } = was.described;
    s.connects.remote.learn(id, was.station, old);
    const asked: string[] = [];
    const handle = h.bus.handle.bind(h.bus);
    h.bus.handle = ((ws: Json, peer: Json, request: Json) => {
      // (what begins, uploads or routes: the status lines a turn shows go on beside them)
      if (request?.method !== "connect.call" || ["begin", "upload", "post"].includes(request?.op)) asked.push(request?.op ?? request?.method);
      return handle(ws, peer, request);
    }) as typeof h.bus.handle;
    const update = "the station that runs this connect needs an update before chat_post can attach files or a card to a new conversation's first message";
    s.rig.claude.last().reads();
    assert.equal(await s.rig.refused(key, "chat_post", { to: "oc_old", text: "附件", files: [file] }), update);
    assert.equal(await s.rig.refused(key, "chat_post", { to: "oc_old", text: "选哪个", card: { type: "options", options: [{ label: "A" }] } }), update);
    assert.deepEqual(asked, [], "nothing uploaded to or begun on H");
    assert.deepEqual(readdirSync(join(h.rig.dir, "run", "connect-uploads")), []);
    const plain = await s.rig.call(key, "chat_post", { to: "oc_old", text: "大家好" });
    const oldTs = /^Posted to oc_old\/(om_bot\d+) \(now one of your conversations\)\./.exec(plain)?.[1];
    assert.ok(oldTs, plain);
    assert.deepEqual(asked, ["begin", "connect.route"]);
    assert.equal(h.rig.store.connectThreadStation("fs", "oc_old", oldTs!), S);
    await h.connects.receive("fs", { type: "message", message: { channel: "oc_old", threadTs: oldTs!, ts: "om_z", user: "ou_ada", text: "收到了", addressed: false } });
    await settle();
    const oldThread = s.rig.store.threadAt(s.rig.hub.surface(id), "oc_old", oldTs!)!;
    assert.deepEqual(s.rig.said(oldThread.id).map((m) => m.text), ["大家好", "收到了"]);
  } finally {
    await close();
    await surface.stop();
    await fake.close();
  }
});

test("a conversation that began before stays where it is; one the station named cannot take runs on the connect's own", async () => {
  const { h, s, close } = workspace();
  const before = message({ text: "<@UBOT> hi" });
  await h.connects.receive("cl", { type: "message", message: before });
  await settle();
  const local = sessionKey("cl", before.channel, before.threadTs);
  assert.ok(h.rig.store.getSession(local), "with no station named: here");

  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  await h.connects.receive("cl", { type: "message", message: reply(before, "1701.1", "<@UBOT> more") });
  await settle();
  assert.equal(h.rig.said(h.rig.thread(before.channel, before.threadTs).id).length, 2, "its thread goes on here");

  s.up = false;
  const fresh = message({ text: "<@UBOT> new" });
  await h.connects.receive("cl", { type: "message", message: fresh });
  await settle();
  assert.ok(h.rig.store.getSession(sessionKey("cl", fresh.channel, fresh.threadTs)), "S off: it runs here");
  assert.equal(h.rig.store.connectThreadStation("cl", fresh.channel, fresh.threadTs), null);
  await close();
});

test("a message for a chat on a station that is off is not lost silently: the thread is told", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> go" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  s.up = false;
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.1", "still there?", { addressed: false }) });
  assert.match(h.rig.chat.lastText(), /desktop/);
  await close();
});

test("a chat's station that stays off: the thread is told once, and again only when the bot is mentioned; once it answers again, told anew", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> go" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  s.up = false;
  const told = () => h.rig.chat.texts().filter((t) => t.includes("desktop")).length;
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.1", "still there?", { addressed: false }) });
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.2", "hello?", { addressed: false }) });
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.3", "anyone?", { addressed: false }) });
  assert.equal(told(), 1, "once while it stays off");
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.4", "<@UBOT> there?", { addressed: true }) });
  assert.equal(told(), 2, "a mention is told again");
  s.up = true;
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.5", "back", { addressed: false }) });
  await settle();
  s.up = false;
  await h.connects.receive("cl", { type: "message", message: reply(first, "1702.6", "gone again?", { addressed: false }) });
  assert.equal(told(), 3, "off again after it answered: told anew");
  assert.equal(h.rig.store.connectThreadStation("cl", first.channel, first.threadTs), S, "still its chat's station");
  await close();
});

test("a chat's station removed from the workspace: its thread is left with one notice, what follows unmentioned is not answered, and a mention starts a new conversation", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> go" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  // S removed: off, and no longer on the roster; the connect starts new conversations here again.
  s.up = false;
  delete h.rig.raw.connects.find((c: Json) => c.id === "cl").station;
  const at = roster.findIndex((p) => p.id === S);
  const [removed] = roster.splice(at, 1);
  try {
    const before = h.rig.chat.texts().length;
    await h.connects.receive("cl", { type: "message", message: reply(first, "1703.1", "still there?", { addressed: false }) });
    await settle();
    assert.equal(h.rig.chat.texts().length, before + 1, "one notice");
    assert.match(h.rig.chat.lastText(), /no longer in this workspace|已不在这个工作区/);
    assert.equal(h.rig.store.connectThreadStation("cl", first.channel, first.threadTs), null, "the thread is left");
    await h.connects.receive("cl", { type: "message", message: reply(first, "1703.2", "hello?", { addressed: false }) });
    await settle();
    assert.equal(h.rig.chat.texts().length, before + 1, "nothing more is said to what does not mention the bot");
    assert.equal(h.rig.store.getSession(sessionKey("cl", first.channel, first.threadTs)), null, "and no chat begins here");
    await h.connects.receive("cl", { type: "message", message: reply(first, "1703.3", "<@UBOT> start over", { addressed: true }) });
    await settle();
    assert.ok(h.rig.store.getSession(sessionKey("cl", first.channel, first.threadTs)), "a mention starts it here");
  } finally {
    roster.splice(at, 0, removed!);
  }
  await close();
});

test("a connect moved to another station runs there, under the id the workspace knows it by; the chats here go on through it", async () => {
  const { h, s, close } = workspace();
  const here = message({ text: "<@UBOT> hi" });
  await h.connects.receive("cl", { type: "message", message: here });
  await settle();
  const key = sessionKey("cl", here.channel, here.threadTs);

  await h.connects.move("cl", S, "ws");
  assert.equal(h.rig.raw.connects.some((c: Json) => c.id === "cl"), false);
  const moved = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`);
  assert.equal(moved?.kind ?? "slack", "slack");
  assert.equal(moved.workspace, undefined, "of S's home workspace: none said");
  assert.equal(s.rig.store.connectThreadStation(`cl@${H}`, here.channel, here.threadTs), H, "H's chat stays H's");

  // S runs the connect now (its own surface, as its Slack part would connect it).
  const local = new Map([[`cl@${H}`, s.rig.chat]]);
  s.rig.hub = s.rig.newHub({ chats: (c) => local.get(c) ?? s.connects.remote.surface(c) });
  // What H's chat says goes out through S's connection.
  const answer = await h.rig.call(key, "chat_post", { to: `${here.channel}/${here.threadTs}`, text: "from H" });
  assert.ok(answer.startsWith("Posted"), answer);
  assert.equal(s.rig.chat.lastText(), "from H");
  // And what comes in its thread reaches H's session.
  await s.connects.receive(`cl@${H}`, { type: "message", message: reply(here, "1703.1", "thanks", { addressed: false }) });
  await settle();
  assert.deepEqual(h.rig.said(h.rig.thread(here.channel, here.threadTs).id).map((m) => m.text).at(-1), "thanks");
  await close();
});

test("across a connect's move every event is handled once, by the station that holds it: one its leaving socket gives as the other takes it, and one after, go to the other; nothing begins on the station it left", async () => {
  const { h, s, close } = workspace();
  // (S runs it once taken, under the id the workspace knows it by)
  s.rig.hub = s.rig.newHub({ chats: (c) => (c === `cl@${H}` ? s.rig.chat : s.connects.remote.surface(c)) });
  const before = h.rig.store.listSessions().length;
  const during = message({ text: "<@UBOT> as it moves", threadTs: "1800.1", ts: "1800.1" });
  const after = message({ text: "<@UBOT> just after", threadTs: "1800.2", ts: "1800.2" });
  /// (what handling it came to: null, or why it was not)
  let late: Promise<string | null> | null = null;
  // (an event H's socket gives at the last moment: as S is taking it, before H heard it was taken)
  const ask = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method === "connect.take" && late === null) {
      late = h.connects.receive("cl", { type: "message", message: during }).then(() => null, (e: Error) => e.message);
      // (what it set going done before S takes it: an event sent on at once would reach S before its entry)
      await new Promise<void>((r) => setImmediate(r));
    }
    return ask(ws, from, request);
  };
  await h.connects.move("cl", S, "ws");
  assert.ok(late !== null, "the event came as S took it");
  assert.equal(await late, null, "taken where it went");
  // (and one its socket gives after the hand-off, before it closed)
  await h.connects.receive("cl", { type: "message", message: after });
  await settle();
  assert.equal(h.rig.store.listSessions().length, before, "nothing began on the station it left");
  for (const m of [during, after]) {
    assert.equal(h.rig.store.threadAt(h.rig.hub.surface("cl"), m.channel, m.threadTs), null, `${m.text}: not here`);
    assert.notEqual(s.rig.store.getSession(sessionKey(`cl@${H}`, m.channel, m.threadTs)), null, `${m.text}: begun on S, once`);
  }
  assert.equal(s.rig.store.listSessions().filter((x) => x.key.includes("1800.")).length, 2, "each once");
  await close();
});

test("a connect moved away and added here again by a person: what its socket here gives is this station's again, not sent where it went", async () => {
  const { h, s, close } = workspace();
  s.rig.hub = s.rig.newHub({ chats: (c) => (c === `cl@${H}` ? s.rig.chat : s.connects.remote.surface(c)) });
  const entry = structuredClone(h.rig.raw.connects.find((c: Json) => c.id === "cl"));
  await h.connects.move("cl", S, "ws");
  // (a person adds the same bot here again, as config.json had it)
  h.rig.raw.connects.push(entry);
  const again = message({ text: "<@UBOT> here again", threadTs: "2000.1", ts: "2000.1" });
  await h.connects.receive("cl", { type: "message", message: again });
  await settle();
  assert.equal(s.rig.store.listSessions().some((x) => x.key.includes("2000.1")), false, "not sent to where it went");
  assert.equal(h.rig.store.listSessions().filter((x) => x.key.includes("2000.1")).length, 1, "taken here, once");
  await close();
});

/// What station `st` keeps of connects' moves under way.
const kept = (st: Station) => {
  try {
    return readdirSync(join(st.rig.dir, "replica", "connects-moving"));
  } catch {
    return [];
  }
};
/// Who holds `cl` (its entry in config.json): H, S, both or neither.
const holders = (h: Station, s: Station) => [h.rig.raw.connects.some((c: Json) => c.id === "cl") ? "H" : "", s.rig.raw.connects.some((c: Json) => c.id === `cl@${H}`) ? "S" : ""].filter((x) => x !== "");

test("a connect's move cut as the station it leaves stops after the other took it, before it dropped its own: both started again, the other holds it alone, the move said done, what the old socket gives goes there", async () => {
  const { h, s, close } = workspace();
  s.rig.hub = s.rig.newHub({ chats: (c) => (c === `cl@${H}` ? s.rig.chat : s.connects.remote.surface(c)) });
  // (H stops right after S's answer, before its own config.json is written: what it would write next fails, as a
  // process gone writes nothing)
  let cut = false;
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    const answer = await handle(ws, from, request);
    if (request?.method === "connect.take") (cut = true), Object.freeze(h.rig.raw);
    return answer;
  };
  await assert.rejects(h.connects.move("cl", S, "ws"));
  assert.ok(cut);
  assert.deepEqual(holders(h, s), ["H", "S"], "cut: both say they hold it");
  (h.rig as Json).raw = { ...h.rig.raw };
  h.restart();
  s.bus.handle = handle;
  await h.connects.settleMoving();
  assert.deepEqual(holders(h, s), ["S"], "started again: S alone");
  assert.equal(h.connects.runsOn("cl"), S, "the move's item says it is there");
  assert.deepEqual(kept(h), [], "nothing of the move kept");
  const late = message({ text: "<@UBOT> late on the old socket", threadTs: "1900.1", ts: "1900.1" });
  await h.connects.receive("cl", { type: "message", message: late });
  await settle();
  assert.notEqual(s.rig.store.getSession(sessionKey(`cl@${H}`, late.channel, late.threadTs)), null, "handled there");
  assert.equal(h.rig.store.listSessions().some((x) => x.key.includes("1900.1")), false, "not here");
  await close();
});

test("a connect's move cut as the station it goes to stops after it took it, before it answered: the one it leaves hears no answer; both started again, the other holds it alone; one that never took it leaves it here", async () => {
  for (const tookIt of [true, false]) {
    const { h, s, close } = workspace();
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method !== "connect.take") return handle(ws, from, request);
      const answer = tookIt ? await handle(ws, from, request) : null;
      s.up = false;
      return answer;
    };
    await assert.rejects(h.connects.move("cl", S, "ws"));
    assert.deepEqual(holders(h, s), tookIt ? ["H", "S"] : ["H"], "cut");
    s.restart();
    // (S heard from again: what was under way with it asked)
    await h.connects.settleMoving(S);
    assert.deepEqual(holders(h, s), tookIt ? ["S"] : ["H"], `${tookIt ? "took it" : "never took it"}: one holder`);
    assert.equal(h.connects.runsOn("cl"), tookIt ? S : null);
    // (nothing left to settle: asked again, the same; nothing of the move kept)
    await h.connects.settleMoving();
    assert.deepEqual(holders(h, s), tookIt ? ["S"] : ["H"]);
    assert.deepEqual(kept(h), [], "nothing of the move kept");
    await close();
  }
});

/// Who holds connect `id` of H's: H, S, both or neither.
const holders2 = (h: Station, s: Station, id: string) => [h.rig.raw.connects.some((c: Json) => c.id === id) ? "H" : "", s.rig.raw.connects.some((c: Json) => c.id === `${id}@${H}`) ? "S" : ""].filter((x) => x !== "");
/// What a station's feishu-threads.json says (read anew, as a station starting would).
const threadsOn = async (st: Station): Promise<Json> => {
  await st.threads.written();
  try {
    return JSON.parse(await readFile(join(st.rig.dir, "feishu-threads.json"), "utf8"));
  } catch {
    return {};
  }
};
/// H's Feishu connect `fl`, its chats' conversations, a topic's root and a chat's reconnect position kept.
function feishuOnH(h: Station): void {
  h.rig.raw.connects.push({ id: "fl", kind: "feishu", feishu: { appId: "cli_fl", appSecret: "sec" } });
  h.threads.begin("fl", "oc_flat", "om_root");
  h.threads.heardTopic("fl", "omt_topic", "om_topic_root");
  h.threads.heard("fl", "oc_flat", 1_700_000_000_123);
  // (another connect's, untouched by its move)
  h.threads.begin("other", "oc_o", "om_o");
}

test("a Feishu connect moved takes where its chats' words go with it (conversations, topics, reconnect positions), in place before it runs there; gone from the station it left; each move one term on", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  // (S's entry written only once its part of the file is: what S's Feishu part starts on finds it)
  let placedFirst: boolean | null = null;
  const list: Json[] = s.rig.raw.connects;
  const push = list.push.bind(list);
  list.push = (...items: Json[]) => {
    placedFirst = s.threads.current(`fl@${H}`, "oc_flat") === "om_root";
    return push(...items);
  };
  await h.connects.move("fl", S, "ws");
  delete (list as Json).push;
  assert.equal(placedFirst, true, "its part in place before its entry");
  const there = await threadsOn(s);
  assert.deepEqual(there[`fl@${H}`], { chats: { oc_flat: "om_root" }, topics: { omt_topic: "om_topic_root" }, seen: { oc_flat: 1_700_000_000_123 } }, "all of it, as the workspace knows it there");
  assert.equal(s.threads.current(`fl@${H}`, "oc_flat"), "om_root", "the flat chat's conversation goes on there");
  assert.deepEqual(s.threads.conversations(`fl@${H}`), [["oc_flat", 1_700_000_000_123]], "read on from where it was heard, never again");
  const here = await threadsOn(h);
  assert.equal(here.fl, undefined, "gone from the station it left");
  assert.deepEqual(here.other, { chats: { oc_o: "om_o" }, topics: {}, seen: {} }, "another connect's untouched");
  const entry = s.rig.raw.connects.find((c: Json) => c.id === `fl@${H}`);
  assert.equal(entry.epoch, 1, "its first move: term 1");
  assert.match(entry.movedIn, /^[0-9a-f]{32}$/, "the hand-over it came by kept with it");
  // (and back: the next term, its part back with it, a new hand-over's token)
  const first = entry.movedIn;
  await s.connects.move(`fl@${H}`, H, "ws");
  const back = h.rig.raw.connects.find((c: Json) => c.id === "fl");
  assert.equal(back.epoch, 2, "moved again: term 2");
  assert.match(back.movedIn, /^[0-9a-f]{32}$/);
  assert.notEqual(back.movedIn, first, "a hand-over of its own");
  assert.equal((await threadsOn(h)).fl?.chats?.oc_flat, "om_root", "its part back here");
  assert.equal((await threadsOn(s))[`fl@${H}`], undefined, "gone there");
  await close();
});

test("a Feishu connect whose move is refused there keeps where its chats' words go here, and nothing of it is left there", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method === "connect.take") throw new Refused("not taken here");
    return handle(ws, from, request);
  };
  await assert.rejects(h.connects.move("fl", S, "ws"));
  assert.equal(h.rig.raw.connects.some((c: Json) => c.id === "fl"), true, "still here");
  assert.deepEqual((await threadsOn(h)).fl?.chats, { oc_flat: "om_root" }, "its part kept here");
  assert.equal(h.threads.current("fl", "oc_flat"), "om_root");
  assert.equal((await threadsOn(s))[`fl@${H}`], undefined, "none there");
  assert.deepEqual(kept(h), [], "nothing of the move kept");
  await close();
});

test("a Feishu connect whose part cannot be written where it goes is refused there: nothing of it kept there, in memory or on disk, and it stays here whole", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  // (S's feishu-threads.json cannot be written: a directory stands where it goes)
  mkdirSync(join(s.rig.dir, "feishu-threads.json", "in-the-way"), { recursive: true });
  await assert.rejects(h.connects.move("fl", S, "ws"));
  assert.deepEqual(holders2(h, s, "fl"), ["H"], "not taken there");
  assert.equal(s.threads.snapshot(`fl@${H}`), null, "nothing of it kept there in memory");
  assert.equal(h.threads.current("fl", "oc_flat"), "om_root");
  assert.deepEqual((await threadsOn(h)).fl?.chats, { oc_flat: "om_root" }, "its part kept here");
  await close();
});

test("a Feishu connect moved to a station from before (which takes the connect and says nothing of its part) keeps its part here, the one copy; one moved to a station that says it took it lets it go", async () => {
  for (const before of [true, false]) {
    const { h, s, close } = workspace();
    feishuOnH(h);
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method !== "connect.take" || !before) return handle(ws, from, request);
      const { feishuThreads: _, ...older } = request;
      await handle(ws, from, older);
      return { ok: true };
    };
    await h.connects.move("fl", S, "ws");
    assert.deepEqual(holders2(h, s, "fl"), ["S"], "moved");
    assert.deepEqual((await threadsOn(h)).fl?.chats, before ? { oc_flat: "om_root" } : undefined, before ? "kept here" : "let go here");
    await close();
  }
  // (a move settled after its answer was lost: by a station proving this hand-over and saying it took the Feishu part
  // with it, let go; by one that took it as a station of before (knowing no part) and runs this version since, which
  // proves the hand-over but kept no receipt of a part, or by a bare holds, kept)
  for (const said of ["takes its part", "proves, knows no part", "holds alone"] as const) {
    const { h, s, close } = workspace();
    feishuOnH(h);
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method === "connect.holds") {
        const a = await handle(ws, from, request);
        return said === "holds alone" ? { holds: a.holds } : a;
      }
      if (request?.method !== "connect.take") return handle(ws, from, request);
      const answer = await handle(ws, from, said === "takes its part" ? request : (({ feishuThreads: _, ...older }) => older)(request));
      s.up = false;
      return answer;
    };
    await assert.rejects(h.connects.move("fl", S, "ws"));
    s.up = true;
    await h.connects.settleMoving(S);
    assert.deepEqual(holders2(h, s, "fl"), ["S"], `${said}: settled`);
    assert.deepEqual((await threadsOn(h)).fl?.chats, said === "takes its part" ? undefined : { oc_flat: "om_root" }, `${said}: ${said === "takes its part" ? "let go here" : "kept here"}`);
    await close();
  }
});

test("a Feishu connect is stopped, what it was taking kept, before its threads and its part are read and it is asked to be taken; once taken there it is let go of here", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  // (as it stops, what its socket was taking ends: two conversations begun one after the other)
  h.hooks.pause = async () => {
    h.threads.begin("fl", "oc_flat", "om_R2");
    await new Promise<void>((r) => setImmediate(r));
    h.threads.begin("fl", "oc_flat", "om_R3");
  };
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method === "connect.take") h.log.push("take");
    return handle(ws, from, request);
  };
  await h.connects.move("fl", S, "ws");
  assert.deepEqual(h.log, ["pause fl", "snapshot fl", "take", "resume fl"], "stopped, then read, then asked; let go once gone");
  assert.equal(s.threads.current(`fl@${H}`, "oc_flat"), "om_R3", "what it took as it stopped went with it");
  assert.equal(h.paused.has("fl"), false, "not left stopped: moved back, it connects");
  await s.connects.move(`fl@${H}`, H, "ws");
  assert.equal(h.threads.current("fl", "oc_flat"), "om_R3");
  assert.deepEqual(holders2(h, s, "fl"), ["H"], "back here");
  await close();
});

test("a Feishu connect stopped to move runs here again where the other refuses it or its part cannot be read; one whose answer is lost stays stopped until the other says, then runs where it holds", async () => {
  // (refused there)
  {
    const { h, s, close } = workspace();
    feishuOnH(h);
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method === "connect.take") throw new Refused("not taken here");
      return handle(ws, from, request);
    };
    await assert.rejects(h.connects.move("fl", S, "ws"));
    assert.deepEqual([h.log.at(-1), h.paused.has("fl"), holders2(h, s, "fl"), kept(h)], ["resume fl", false, ["H"], []], "refused: running here again");
    await close();
  }
  // (its part not read: never asked)
  {
    const { h, s, close } = workspace();
    feishuOnH(h);
    h.hooks.snapshot = () => {
      throw new Error("unreadable");
    };
    let asked = false;
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method === "connect.take") asked = true;
      return handle(ws, from, request);
    };
    await assert.rejects(h.connects.move("fl", S, "ws"), /unreadable/);
    assert.deepEqual([asked, h.paused.has("fl"), holders2(h, s, "fl"), kept(h)], [false, false, ["H"], []], "not asked: running here again");
    await close();
  }
  // (taken or not there, its answer lost: stopped here until it says)
  for (const tookIt of [true, false]) {
    const { h, s, close } = workspace();
    feishuOnH(h);
    const handle = s.bus.handle.bind(s.bus);
    s.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method !== "connect.take") return handle(ws, from, request);
      const answer = tookIt ? await handle(ws, from, request) : null;
      s.up = false;
      return answer;
    };
    await assert.rejects(h.connects.move("fl", S, "ws"));
    assert.equal(h.paused.has("fl"), true, `${tookIt}: stopped while not known`);
    s.restart();
    await h.connects.settleMoving(S);
    assert.deepEqual(holders2(h, s, "fl"), tookIt ? ["S"] : ["H"], `${tookIt}: one holder`);
    assert.equal(h.paused.has("fl"), false, `${tookIt}: no longer stopped (${tookIt ? "gone from here" : "running here again"})`);
    await close();
  }
});

test("a Feishu connect's move kept under way across a stop keeps it from running here until settled: once the other says it never took it, it runs here again", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method !== "connect.take") return handle(ws, from, request);
    s.up = false;
    return null;
  };
  await assert.rejects(h.connects.move("fl", S, "ws"));
  // (H stops and starts again: what it paused in memory gone, its move kept on disk)
  h.paused.clear();
  h.restart();
  assert.equal(h.connects.isMoving("fl"), true, "its move kept under way: its connects do not connect it (connects.ts `moving`)");
  s.restart();
  await h.connects.settleMoving(S);
  assert.equal(h.connects.isMoving("fl"), false, "settled: never taken");
  assert.equal(h.log.at(-1), "resume fl", "brought in line again: it connects here");
  assert.deepEqual(holders2(h, s, "fl"), ["H"]);
  await close();
});

test("a connect whose move to one station is not settled goes to no other meanwhile; asked again to the same one, it is settled first: taken there, done; still unknown, refused, its move kept as it was", async () => {
  const C = "cccc3333";
  const { h, s, close } = workspace({ more: [{ id: C, name: "third" }] });
  feishuOnH(h);
  // (S takes it, its answer lost)
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method !== "connect.take") return handle(ws, from, request);
    await handle(ws, from, request);
    s.up = false;
    return null;
  };
  await assert.rejects(h.connects.move("fl", S, "ws"));
  const record = () => readdirSync(join(h.rig.dir, "replica", "connects-moving")).map((n) => readFileSync(join(h.rig.dir, "replica", "connects-moving", n), "utf8"));
  const before = record();
  assert.equal(before.length, 1);
  await assert.rejects(h.connects.move("fl", C, "ws"), (e: Error & { status?: number }) => e.status === 409);
  assert.deepEqual(record(), before, "not to a third station: its move kept as it was");
  // (S still away: asked again to it, refused, kept)
  await assert.rejects(h.connects.move("fl", S, "ws"), (e: Error & { status?: number }) => e.status === 409);
  assert.deepEqual(record(), before, "still unknown: kept as it was, its token too");
  // (S back, holding it: asked again, it is done)
  s.up = true;
  s.bus.handle = handle;
  await h.connects.move("fl", S, "ws");
  assert.deepEqual(holders2(h, s, "fl"), ["S"], "settled as the move it was");
  assert.deepEqual(kept(h), []);
  await close();
});

test("a Feishu connect stopped before it is asked to be taken says so (drained, as Pion's host asks); one that is not stopped does not", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  const said: Json[] = [];
  const handle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws: string, from: string, request: Json) => {
    if (request?.method === "connect.take") said.push([request.connect.id, request.drained]);
    return handle(ws, from, request);
  };
  await h.connects.move("fl", S, "ws");
  await h.connects.move("cl", S, "ws");
  assert.deepEqual(said, [["fl", true], ["cl", undefined]]);
  await close();
});

test("a taken Feishu part keeps only well-formed entries, and the later reconnect position of the two", async () => {
  const dir = mkdtempSync(join(tmpdir(), "feishu-threads-"));
  const t = new FeishuThreads(join(dir, "feishu-threads.json"));
  t.heard("c", "oc_1", 500);
  t.heard("c", "oc_2", 900);
  await t.importSnapshot("c", { chats: { oc_1: "om_1", oc_bad: 3, "": "om_x" }, topics: { tp: "om_t", tp2: "" }, seen: { oc_1: 400, oc_2: 1000, oc_3: -1, oc_4: Number.NaN, oc_5: "7" } });
  assert.deepEqual(t.snapshot("c"), { chats: { oc_1: "om_1" }, topics: { tp: "om_t" }, seen: { oc_1: 500, oc_2: 1000 } });
  await t.importSnapshot("c", "not a part");
  await t.importSnapshot("d", { chats: {} });
  assert.equal(t.snapshot("d"), null, "nothing taken: none kept");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "feishu-threads.json"), "utf8")).c.seen, { oc_1: 500, oc_2: 1000 }, "written before it settles");
  await t.drop("c");
  assert.equal(t.snapshot("c"), null);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "feishu-threads.json"), "utf8")), {}, "let go on disk");
  await rm(dir, { recursive: true, force: true });
});

test("connect.holds says verified only for the very hand-over the asker made, by the same secret, in the same workspace", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").slack = { botToken: "xoxb-1", appToken: "xapp-1" };
  const print = fingerprint("slack", { botToken: "xoxb-1" });
  await h.connects.move("cl", S, "ws");
  const transferId = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`).movedIn;
  const ask = (request: Json) => s.bus.handle("ws", H, { method: "connect.holds", connect: { id: "cl", origin: H }, ...request });
  assert.deepEqual(await ask({ fingerprint: print, transferId }), { holds: true, verified: true }, "this hand-over (a Slack connect: no Feishu part taken)");
  assert.deepEqual(await ask({ transferId }), { holds: true, verified: true }, "by the id, this hand-over");
  assert.deepEqual(await ask({ fingerprint: print, transferId: "another" }), { holds: true, verified: false }, "another hand-over");
  assert.deepEqual(await ask({ fingerprint: print }), { holds: true, verified: false }, "none named");
  assert.deepEqual(await ask({ fingerprint: "not-this-one", transferId }), { holds: false, verified: false }, "another secret");
  assert.deepEqual(await ask({ connect: { id: "zz", origin: H } }), { holds: false, verified: false }, "another connect");
  await close();
});

test("connect.holds says a Feishu part was taken only where the hand-over it proves wrote one: a connect taken by a station of before, started again on this one since, says not", async () => {
  const { h, s, close } = workspace();
  feishuOnH(h);
  await h.connects.move("fl", S, "ws");
  const entry = s.rig.raw.connects.find((c: Json) => c.id === `fl@${H}`);
  assert.equal(entry.movedInFeishuThreads, true, "its receipt kept with the hand-over it came by");
  const ask = () => s.bus.handle("ws", H, { method: "connect.holds", connect: { id: "fl", origin: H }, transferId: entry.movedIn });
  assert.deepEqual(await ask(), { holds: true, verified: true, feishuThreads: true });
  delete entry.movedInFeishuThreads;
  assert.deepEqual(await ask(), { holds: true, verified: true }, "proven, no part said");
  // (moved on again: the receipt goes with neither, the next taker writes its own)
  entry.movedInFeishuThreads = true;
  await s.connects.move(`fl@${H}`, H, "ws");
  const back = h.rig.raw.connects.find((c: Json) => c.id === "fl");
  assert.equal(back.movedInFeishuThreads, true, "written by the taker for this hand-over");
  await close();
});

test("a move under way is never settled by a station holding one of its id by another hand-over; a station from before (no verified) or a move kept from before (no token) settles it by holds alone", async () => {
  assert.equal(heldOf({ holds: true, verified: true }, "t"), "yes");
  assert.equal(heldOf({ holds: true, verified: false }, "t"), "unproven");
  assert.equal(heldOf({ holds: true }, "t"), "yes", "a station from before");
  assert.equal(heldOf({ holds: true, verified: false }, undefined), "yes", "a move kept from before");
  assert.equal(heldOf({ holds: false, verified: false }, "t"), "no");
  assert.equal(heldOf(null, "t"), "no");
  assert.deepEqual([nextEpoch(undefined), nextEpoch(1), nextEpoch(41), nextEpoch(0), nextEpoch(-3), nextEpoch(1.5), nextEpoch("2")], [1, 2, 42, 1, 1, 1, 1]);

  // (S takes it, then stops before it answered: H hears nothing and keeps the move)
  const cutAfterTake = (st: Station, holdsOnly = false) => {
    const handle = st.bus.handle.bind(st.bus);
    st.bus.handle = async (ws: string, from: string, request: Json) => {
      if (request?.method === "connect.holds" && holdsOnly) return { holds: (await handle(ws, from, request)).holds };
      if (request?.method !== "connect.take") return handle(ws, from, request);
      const answer = await handle(ws, from, request);
      st.up = false;
      return answer;
    };
  };
  const { h, s, close } = workspace();
  cutAfterTake(s);
  await assert.rejects(h.connects.move("cl", S, "ws"));
  s.up = true;
  // (what S holds came by another hand-over since: one a person added, or a later move's)
  const there = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`);
  const ours = there.movedIn;
  there.movedIn = "a-later-hand-over";
  await h.connects.settleMoving(S);
  assert.deepEqual(holders(h, s), ["H", "S"], "not taken as this one's: H's entry kept");
  assert.equal(kept(h).length, 1, "the move still under way");
  // (asked again once S holds it by this one: settled)
  there.movedIn = ours;
  await h.connects.settleMoving(S);
  assert.deepEqual(holders(h, s), ["S"], "this hand-over's: H's end done");
  assert.deepEqual(kept(h), []);
  await close();

  // (a station from before answers holds alone: taken as it was before)
  const w = workspace();
  cutAfterTake(w.s, true);
  await assert.rejects(w.h.connects.move("cl", S, "ws"));
  w.s.up = true;
  await w.h.connects.settleMoving(S);
  assert.deepEqual(holders(w.h, w.s), ["S"], "a bare holds from a station from before settles it");
  assert.deepEqual(kept(w.h), []);
  await w.close();
});

test("a connect is added on one station of the workspace: the same bot on another is refused, named by where it is", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").slack = { botToken: "xoxb-1", appToken: "xapp-1" };
  assert.equal(await s.connects.heldBy("ws", "slack", { botToken: "xoxb-1" }), "laptop");
  assert.equal(await s.connects.heldBy("ws", "slack", { botToken: "xoxb-2" }), null);
  assert.equal(fingerprint("slack", {}), null, "one with no token yet is not asked about");
  await close();
});

const S2 = "cccc3333";
const RIG = "dddd4444";
const UNCHECKED = "eeee5555";

function multiWorkspace(loads: Record<string, () => Promise<Json> | Json>) {
  const fullRoster = [
    { id: H, name: "host-h" },
    { id: S, name: "worker-s1" },
    { id: S2, name: "worker-s2" },
    { id: RIG, name: "rig-gpu", mode: "tasks" },
    { id: UNCHECKED, name: "unchecked-s3" },
  ];
  const stations = new Map<string, Station>();
  const make = (id: string): Station => {
    const rig = new Rig({ place: { workspace: "ws", station: id } });
    const station = { rig, up: true } as Station;
    const wire = () => {
      const bus = new PeerBus({ sleep: async () => {} });
      bus.attach(async (to, ws, request) => {
        const there = stations.get(to);
        if (there === undefined || !there.up || !station.up) throw new Error("station unreachable");
        const answer = across(await there.bus.handle(ws ?? "ws", id, across(request)));
        if (!there.up) throw new Error("station unreachable");
        return answer;
      });
      bus.on("describe", async () => {
        const fn = loads[id];
        return fn ? await fn() : { sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 50 } } };
      });
      station.bus = bus;
      station.connects = new WorkspaceConnects({
        data: rig.dir,
        hub: () => rig.hub,
        store: rig.store,
        config: { raw: () => rig.raw, updateSoon: async (f) => f(rig.raw) },
        bus,
        here: () => id,
        home: () => "ws",
        stations: (ws) => (ws === "ws" ? fullRoster : []),
        names: () => null,
        selfLoad: async () => {
          const fn = loads[id];
          return fn ? await fn() : { sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 50 } } };
        },
        // Non-resolving test timer so synchronous/microtask describe answers always settle before deadline.
        sleep: () => new Promise<void>(() => {}),
        describeTimeoutMs: 1500,
      });
    };
    station.restart = () => {
      station.up = true;
      wire();
    };
    const config = () => {
      const read = hubConfig(rig.raw, rig.dir);
      read.connects.push(...station.connects.remote.connects());
      return read;
    };
    Object.defineProperty(rig, "config", { get: config, configurable: true });
    const local = new Map<string, ChatSurface>([["cl", rig.chat], ["gpt", rig.gptChat], ["team", rig.teamChat]]);
    station.local = local;
    rig.hub = rig.newHub({ chats: (c) => (rig.raw.connects.some((e: Json) => e.id === c) ? local.get(c) : undefined) ?? station.connects.remote.surface(c) });
    wire();
    stations.set(id, station);
    return station;
  };
  const h = make(H);
  const s1 = make(S);
  const s2 = make(S2);
  const rigSt = make(RIG);
  const unchecked = make(UNCHECKED);
  for (const st of [s1, s2, rigSt, unchecked]) st.rig.raw.connects = [];
  return {
    h, s1, s2, rigSt, unchecked,
    close: async () => {
      for (const st of [h, s1, s2, rigSt, unchecked]) await st.rig.close();
    },
  };
}

test("multi-station allowlist: balances by running.turns, memory ratio, round-robin tie-break, and strictly excludes unchecked and mode=tasks stations", async () => {
  let s1Turns = 2;
  let s2Turns = 0;
  let s1Avail = 80;
  let s2Avail = 40;
  const { h, s1, s2, rigSt, unchecked, close } = multiWorkspace({
    [S]: () => ({ sessions: true, load: { running: { turns: s1Turns }, memory: { totalBytes: 100, availableBytes: s1Avail } } }),
    [S2]: () => ({ sessions: true, load: { running: { turns: s2Turns }, memory: { totalBytes: 100, availableBytes: s2Avail } } }),
    [RIG]: () => ({ mode: "tasks", sessions: false, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 99 } } }),
    [UNCHECKED]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 99 } } }),
  });
  // Allowlist includes S, S2, RIG (must be excluded), and does NOT include UNCHECKED or H.
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, S2, RIG];

  // 1. Lowest turns wins: S2 (0) beats S1 (2); RIG and UNCHECKED never chosen.
  const m1 = message({ text: "<@UBOT> task 1", threadTs: "3001.1", ts: "3001.1" });
  await h.connects.receive("cl", { type: "message", message: m1 });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m1.channel, m1.threadTs), S2);
  assert.equal(rigSt.rig.store.listSessions().length, 0);
  assert.equal(unchecked.rig.store.listSessions().length, 0);

  // 2. Equal turns (0 == 0): higher available memory ratio wins (S1 80% > S2 40%).
  s1Turns = 0;
  s2Turns = 0;
  const m2 = message({ text: "<@UBOT> task 2", threadTs: "3001.2", ts: "3001.2" });
  await h.connects.receive("cl", { type: "message", message: m2 });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m2.channel, m2.threadTs), S);

  // 3. Equal turns AND equal memory: round-robin alternates S2 -> S1 -> S2.
  s1Avail = 50;
  s2Avail = 50;
  const m3 = message({ text: "<@UBOT> task 3", threadTs: "3001.3", ts: "3001.3" });
  await h.connects.receive("cl", { type: "message", message: m3 });
  await settle();
  const m4 = message({ text: "<@UBOT> task 4", threadTs: "3001.4", ts: "3001.4" });
  await h.connects.receive("cl", { type: "message", message: m4 });
  await settle();
  const m5 = message({ text: "<@UBOT> task 5", threadTs: "3001.5", ts: "3001.5" });
  await h.connects.receive("cl", { type: "message", message: m5 });
  await settle();
  assert.deepEqual(
    [
      h.rig.store.connectThreadStation("cl", m3.channel, m3.threadTs),
      h.rig.store.connectThreadStation("cl", m4.channel, m4.threadTs),
      h.rig.store.connectThreadStation("cl", m5.channel, m5.threadTs),
    ],
    [S2, S, S2],
  );
  assert.equal(unchecked.rig.store.listSessions().length, 0, "unchecked station must never receive a session");
  assert.equal(rigSt.rig.store.listSessions().length, 0, "tasks-only rig must never receive a session");
  await close();
});

test("multi-station allowlist: simultaneous arrivals spread across pool via inflight count", async () => {
  const gate = Promise.withResolvers<void>();
  const { h, s1, s2, close } = multiWorkspace({
    // S1 has strictly higher memory so without inflight tracking both simultaneous messages would hit S1.
    [S]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, S2];
  // Hold the first forward to S1 until the second message has already picked its station.
  const origHandle = s1.bus.handle.bind(s1.bus);
  let heldOnce = false;
  s1.bus.handle = async (ws, from, req) => {
    if (req?.method === "connect.event" && !heldOnce) {
      heldOnce = true;
      await gate.promise;
    }
    return origHandle(ws, from, req);
  };
  const m1 = message({ text: "<@UBOT> burst 1", threadTs: "3002.1", ts: "3002.1" });
  const m2 = message({ text: "<@UBOT> burst 2", threadTs: "3002.2", ts: "3002.2" });
  const p1 = h.connects.receive("cl", { type: "message", message: m1 });
  const p2 = h.connects.receive("cl", { type: "message", message: m2 });
  await new Promise<void>((r) => setImmediate(r));
  gate.resolve();
  await Promise.all([p1, p2]);
  await settle();
  const picked = [
    h.rig.store.connectThreadStation("cl", m1.channel, m1.threadTs),
    h.rig.store.connectThreadStation("cl", m2.channel, m2.threadTs),
  ].sort();
  assert.deepEqual(picked, [S, S2].sort(), "simultaneous messages must spread across S1 and S2");
  await close();
});

test("multi-station allowlist: primary forward failure falls over to next allowlisted station; if all unreachable and here is not allowlisted, refuses local fallback", async () => {
  const { h, s1, s2, close } = multiWorkspace({
    [S]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, load: { running: { turns: 1 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, S2];

  // Primary (S1) fails on connect.event -> must fail over to S2.
  const origHandle = s1.bus.handle.bind(s1.bus);
  s1.bus.handle = async (ws, from, req) => {
    if (req?.method === "connect.event") throw new Error("forward failed");
    return origHandle(ws, from, req);
  };
  const m1 = message({ text: "<@UBOT> failover", threadTs: "3003.1", ts: "3003.1" });
  await h.connects.receive("cl", { type: "message", message: m1 });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m1.channel, m1.threadTs), S2);

  // All allowlisted stations offline and H is NOT in allowlist -> MUST NOT fall back to H!
  s1.up = false;
  s2.up = false;
  const beforeSessions = h.rig.store.listSessions().length;
  const m2 = message({ text: "<@UBOT> nobody home", threadTs: "3003.2", ts: "3003.2" });
  await h.connects.receive("cl", { type: "message", message: m2 });
  await settle();
  assert.equal(h.rig.store.listSessions().length, beforeSessions, "must never start session on non-allowlisted H");
  assert.equal(h.rig.store.connectThreadStation("cl", m2.channel, m2.threadTs), null);
  assert.match(h.rig.chat.lastText(), /worker-s1/);
  assert.match(h.rig.chat.lastText(), /worker-s2/);

  // When H IS explicitly in the allowlist and remote peers are offline -> falls back to H.
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, H];
  const m3 = message({ text: "<@UBOT> local allowed", threadTs: "3003.3", ts: "3003.3" });
  await h.connects.receive("cl", { type: "message", message: m3 });
  await settle();
  assert.ok(h.rig.store.getSession(sessionKey("cl", m3.channel, m3.threadTs)), "H is in allowlist so local fallback is allowed");
  await close();
});

test("connect move preserves stations allowlist; PUT /connects/:id and overview handle single/multi/empty/preserve cleanly", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [H, S];
  await h.connects.move("cl", S, "ws");
  const moved = s.rig.raw.connects.find((c: Json) => c.id === `cl@${H}`);
  assert.deepEqual(moved.stations, [H, S], "stations allowlist moves intact with connect entry");

  // Exercise PUT /connects/:id and overview startsOn / startsOnStations directly.
  const viewer = { sub: "u1", email: "a@example.com", name: "Ada", role: "owner" as const, workspace: "ws", home: true, device: "d1" };
  const edits = connectEdits({
    config: { raw: () => s.rig.raw, updateSoon: async (f: (r: Json) => void) => f(s.rig.raw) } as never,
    data: s.rig.dir,
    hub: () => s.rig.hub,
    overview: (v, lang) => overview({ store: s.rig.store, hub: s.rig.hub, cloud: { state: null, membership: () => null, reached: true } as never, config: () => s.rig.raw }, v, lang),
    entry: () => undefined,
  });
  const req = { viewer, lang: "en" as const, path: "/connects/cl2" } as never;
  const ovMulti: any = await edits.putConnect(req, "cl2", { bind: { runtime: "claude" }, stations: [" s1 ", "s2", "s1", ""] });
  const cMulti = ovMulti.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cMulti.startsOn, "s1");
  assert.deepEqual(cMulti.startsOnStations, ["s1", "s2"]);
  assert.deepEqual(s.rig.raw.connects.find((c: Json) => c.id === "cl2").stations, ["s1", "s2"]);

  // Partial update omitting station/stations preserves both.
  const ovKept: any = await edits.putConnect(req, "cl2", { enabled: false });
  const cKept = ovKept.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cKept.startsOn, "s1");
  assert.deepEqual(cKept.startsOnStations, ["s1", "s2"]);

  // Single station via stations: ["s2"] writes station="s2" and drops stations.
  const ovOne: any = await edits.putConnect(req, "cl2", { stations: ["s2"] });
  const cOne = ovOne.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cOne.startsOn, "s2");
  assert.deepEqual(cOne.startsOnStations, ["s2"]);
  assert.equal(s.rig.raw.connects.find((c: Json) => c.id === "cl2").stations, undefined);

  // Empty stations: [] clears both.
  const ovEmpty: any = await edits.putConnect(req, "cl2", { stations: [] });
  const cEmpty = ovEmpty.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cEmpty.startsOn, null);
  assert.equal(cEmpty.startsOnStations, null);

  // Legacy single `station` clears old `stations`.
  await edits.putConnect(req, "cl2", { stations: ["s1", "s2"] });
  const ovLegacy: any = await edits.putConnect(req, "cl2", { station: "s3" });
  const cLegacy = ovLegacy.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cLegacy.startsOn, "s3");
  assert.deepEqual(cLegacy.startsOnStations, ["s3"]);
  assert.equal(s.rig.raw.connects.find((c: Json) => c.id === "cl2").stations, undefined);

  // Workspace-prefixed addresses from older clients ("ws1/s1", "ws1/s2") are normalized to bare station ids.
  const ovPrefixed: any = await edits.putConnect(req, "cl2", { stations: ["ws1/s1", "ws1/s2", "s1"] });
  const cPrefixed = ovPrefixed.connects.find((c: Json) => c.id === "cl2");
  assert.equal(cPrefixed.startsOn, "s1");
  assert.deepEqual(cPrefixed.startsOnStations, ["s1", "s2"]);
  assert.deepEqual(s.rig.raw.connects.find((c: Json) => c.id === "cl2").stations, ["s1", "s2"]);
  await close();
});

test("PUT /connects/:id keeps, sets, checks and clears a Comma connect's workerBind, and the overview says it of Comma connects alone", async () => {
  const { s, close } = workspace();
  const viewer = { sub: "u1", email: "a@example.com", name: "Ada", role: "owner" as const, workspace: "ws", home: true, device: "d1" };
  const edits = connectEdits({
    config: { raw: () => s.rig.raw, updateSoon: async (f: (r: Json) => void) => f(s.rig.raw) } as never,
    data: s.rig.dir,
    hub: () => s.rig.hub,
    overview: (v, lang) => overview({ store: s.rig.store, hub: s.rig.hub, cloud: { state: null, membership: () => null, reached: true } as never, config: () => s.rig.raw }, v, lang),
    entry: () => undefined,
  });
  const req = { viewer, lang: "en" as const, path: "/connects/cm" } as never;
  const saved = () => s.rig.raw.connects.find((c: Json) => c.id === "cm");
  const shown = (ov: any) => ov.connects.find((c: Json) => c.id === "cm");

  // A Comma connect says `workerBind: null` while its Workers follow `bind`; a Slack one says nothing of it.
  await edits.putConnect(req, "sl", { bind: { runtime: "claude" } });
  const ov0: any = await edits.putConnect(req, "cm", { kind: "comma", bind: { runtime: "claude", model: "opus" } });
  assert.equal(shown(ov0).workerBind, null);
  assert.equal("workerBind" in ov0.connects.find((c: Json) => c.id === "sl"), false);

  // Switched on with no runtime named: from bind's runtime; a model of another runtime runs on it.
  const ov1: any = await edits.putConnect(req, "cm", { workerBind: { model: "sonnet", effort: "high" } });
  assert.deepEqual(saved().workerBind, { runtime: "claude", model: "sonnet", effort: "high" });
  assert.deepEqual(shown(ov1).workerBind, { runtime: "claude", model: "sonnet", effort: "high", profile: null });
  await edits.putConnect(req, "cm", { workerBind: { runtime: "codex" } });
  assert.deepEqual(saved().workerBind, { runtime: "codex" }, "what went with the old runtime is not kept on another");

  // Edits of anything else keep it; a cwd over the pages is never taken; an unknown runtime or profile is refused.
  await edits.putConnect(req, "cm", { enabled: false, bind: { model: "haiku" } });
  assert.deepEqual(saved().workerBind, { runtime: "codex" });
  assert.equal(saved().bind.model, "haiku");
  await edits.putConnect(req, "cm", { workerBind: { cwd: "/etc", model: "gpt-6.2-sol" } });
  assert.equal(saved().workerBind.cwd, undefined);
  await assert.rejects(() => edits.putConnect(req, "cm", { workerBind: { runtime: "nope" } }));
  await assert.rejects(() => edits.putConnect(req, "cm", { workerBind: { profile: "cc" } }));
  await assert.rejects(() => edits.putConnect(req, "cm", { workerBind: "codex" }), (e: any) => e?.status === 400);
  await assert.rejects(() => edits.putConnect(req, "sl", { workerBind: { runtime: "claude" } }), (e: any) => e?.status === 400);

  // Cleared by null: its Workers follow bind again.
  const ov2: any = await edits.putConnect(req, "cm", { workerBind: null });
  assert.equal(saved().workerBind, undefined);
  assert.equal(shown(ov2).workerBind, null);
  assert.equal(hubConfig(s.rig.raw, s.rig.dir).connects.find((c) => c.id === "cm")!.workerBind, undefined);

  // A connect that is no Comma one any more keeps none.
  await edits.putConnect(req, "cm", { workerBind: { model: "sonnet" } });
  await edits.putConnect(req, "cm", { kind: "slack" });
  assert.equal(saved().workerBind, undefined);

  // Cleared though the Router's own account has since stopped running its model: only a bind given is checked.
  const cc = () => s.rig.raw.profiles.find((p: Json) => p.id === "cc");
  cc().models = ["opus", "sonnet"];
  await edits.putConnect(req, "cm", { kind: "comma", bind: { runtime: "claude", model: "opus", profile: "cc" }, workerBind: { model: "sonnet" } });
  cc().disabledModels = ["opus"];
  await edits.putConnect(req, "cm", { workerBind: null });
  assert.equal(saved().workerBind, undefined);
  await assert.rejects(() => edits.putConnect(req, "cm", { bind: { model: "opus" } }), "a bind given is still checked");
  await close();
});

test("multi-station allowlist: workspace-prefixed station addresses in config are normalized to bare ids before dispatch", async () => {
  const { h, s1, s2, close } = multiWorkspace({
    [S]: () => ({ sessions: true, load: { running: { turns: 1 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
    [S2]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [`ws/${S}`, `ws/${S2}`];
  const m = message({ text: "<@UBOT> prefixed config", threadTs: "3004.1", ts: "3004.1" });
  await h.connects.receive("cl", { type: "message", message: m });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m.channel, m.threadTs), S2);
  assert.ok(s2.rig.store.getSession(sessionKey(`cl@${H}`, m.channel, m.threadTs)));
  assert.equal(s1.rig.store.listSessions().length, 0);
  await close();
});

test("PUT /connects/:id restricts station routing changes to workspace owners/admins (403) and supports autoStation", async () => {
  const { s, close } = workspace();
  const owner = { sub: "u1", email: "owner@example.com", name: "Owner", role: "owner" as const, workspace: "ws", home: true, device: "d1" };
  const member = { sub: "u2", email: "member@example.com", name: "Member", role: "member" as const, workspace: "ws", home: true, device: "d2" };
  const edits = connectEdits({
    config: { raw: () => s.rig.raw, updateSoon: async (f: (r: Json) => void) => f(s.rig.raw) } as never,
    data: s.rig.dir,
    hub: () => s.rig.hub,
    overview: (v, lang) => overview({ store: s.rig.store, hub: s.rig.hub, cloud: { state: null, membership: () => null, reached: true } as never, config: () => s.rig.raw }, v, lang),
    entry: () => undefined,
  });
  const ownerReq = { viewer: owner, lang: "en" as const, path: "/connects/c-perm" } as never;
  const memberReq = { viewer: member, lang: "en" as const, path: "/connects/c-perm" } as never;

  // Owner creates connect with autoStation: true -> overview emits startsOnAuto: true, startsOn/startsOnStations null.
  const ovAuto: any = await edits.putConnect(ownerReq, "c-perm", { bind: { runtime: "claude" }, autoStation: true });
  const cAuto = ovAuto.connects.find((c: Json) => c.id === "c-perm");
  assert.equal(cAuto.startsOnAuto, true);
  assert.equal(cAuto.startsOn, null);
  assert.equal(cAuto.startsOnStations, null);
  assert.equal(s.rig.raw.connects.find((c: Json) => c.id === "c-perm").autoStation, true);

  // Member editing non-routing field (enabled) succeeds and preserves autoStation: true.
  const ovNonRoute: any = await edits.putConnect(memberReq, "c-perm", { enabled: false });
  const cNonRoute = ovNonRoute.connects.find((c: Json) => c.id === "c-perm");
  assert.equal(cNonRoute.enabled, false);
  assert.equal(cNonRoute.startsOnAuto, true);

  // Member changing autoStation / stations / station is refused with 403.
  await assert.rejects(() => edits.putConnect(memberReq, "c-perm", { autoStation: false }), (e: any) => e?.status === 403);
  await assert.rejects(() => edits.putConnect(memberReq, "c-perm", { stations: ["s1", "s2"] }), (e: any) => e?.status === 403);
  await assert.rejects(() => edits.putConnect(memberReq, "c-perm", { station: "s1" }), (e: any) => e?.status === 403);

  // Member creating a new connect with non-default routing is refused with 403.
  await assert.rejects(() => edits.putConnect(memberReq, "c-member-new", { bind: { runtime: "claude" }, autoStation: true }), (e: any) => e?.status === 403);

  // Invalid autoStation type returns 400.
  await assert.rejects(() => edits.putConnect(ownerReq, "c-perm", { autoStation: "yes" }), (e: any) => e?.status === 400);

  // Owner switching from autoStation: true to manual stations clears autoStation.
  const ovManual: any = await edits.putConnect(ownerReq, "c-perm", { stations: ["s1", "s2"] });
  const cManual = ovManual.connects.find((c: Json) => c.id === "c-perm");
  assert.equal(cManual.startsOnAuto, undefined);
  assert.deepEqual(cManual.startsOnStations, ["s1", "s2"]);
  assert.equal(s.rig.raw.connects.find((c: Json) => c.id === "c-perm").autoStation, undefined);
  await close();
});

test("autoStation: dispatches only to online stations with acceptAutoChats===true && mode!=='tasks' by live load, and refuses fallback when 0 allowlisted are online", async () => {
  const { h, s1, s2, rigSt, close } = multiWorkspace({
    [H]: () => ({ sessions: true, acceptAutoChats: false, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 95 } } }),
    [S]: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 2 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
    [S2]: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 60 } } }),
    [RIG]: () => ({ sessions: true, mode: "tasks", acceptAutoChats: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 99 } } }),
  });
  const entry = h.rig.raw.connects.find((c: Json) => c.id === "cl");
  entry.autoStation = true;
  delete entry.station;
  delete entry.stations;

  // S2 has acceptAutoChats: true and lowest load (0 turns); H has acceptAutoChats: false and RIG is mode: "tasks".
  const m1 = message({ text: "<@UBOT> auto balance 1", threadTs: "4001.1", ts: "4001.1" });
  await h.connects.receive("cl", { type: "message", message: m1 });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m1.channel, m1.threadTs), S2);
  assert.ok(s2.rig.store.getSession(sessionKey(`cl@${H}`, m1.channel, m1.threadTs)));
  assert.equal(h.rig.store.listSessions().length, 0, "must not route to H when H.acceptAutoChats is false");
  assert.equal(rigSt.rig.store.listSessions().length, 0, "must not route to tasks-only RIG");
  await close();

  // Hard invariant: when 0 stations return acceptAutoChats: true, refuse dispatch and NEVER fall back to H.
  const none = multiWorkspace({
    [H]: () => ({ sessions: true, acceptAutoChats: false, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 95 } } }),
    [S]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, acceptAutoChats: false, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
  });
  none.h.rig.raw.connects.find((c: Json) => c.id === "cl").autoStation = true;
  const m2 = message({ text: "<@UBOT> auto none", threadTs: "4002.1", ts: "4002.1" });
  await none.h.connects.receive("cl", { type: "message", message: m2 });
  await settle();
  assert.equal(none.h.rig.store.listSessions().length, 0, "must NOT fall back to local H when 0 allowlisted stations are online");
  assert.equal(none.s1.rig.store.listSessions().length, 0);
  assert.equal(none.s2.rig.store.listSessions().length, 0);
  assert.match(none.h.rig.chat.lastText(), /⚠️/, "should post away notice when no allowlisted station is reachable");
  await none.close();
});

test("autoStation: a station with fewer agents but its CPUs full is passed over for a quieter one; when every one is full, the least busy still takes it", async () => {
  let s1Busy = 0.97;
  let s2Busy = 0.1;
  let s1Load = [2, 2, 2];
  const { h, s1, s2, close } = multiWorkspace({
    [H]: () => ({ sessions: true, acceptAutoChats: false, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 95 } } }),
    [S]: () => ({ sessions: true, acceptAutoChats: true, load: { cpus: 8, cpuBusy: { share: s1Busy, seconds: 60 }, loadAvg: s1Load, running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, acceptAutoChats: true, load: { cpus: 8, cpuBusy: { share: s2Busy, seconds: 60 }, loadAvg: [1, 1, 1], running: { turns: 2 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  const entry = h.rig.raw.connects.find((c: Json) => c.id === "cl");
  entry.autoStation = true;
  delete entry.station;
  delete entry.stations;
  const at = (m: Json) => h.rig.store.connectThreadStation("cl", m.channel, m.threadTs);

  // S runs no agent but its CPUs are 97% busy: S2, two agents and 10% busy, takes it.
  const m1 = message({ text: "<@UBOT> cpu 1", threadTs: "4101.1", ts: "4101.1" });
  await h.connects.receive("cl", { type: "message", message: m1 });
  await settle();
  assert.equal(at(m1), S2);

  // S's CPUs 30% busy but its run queue 2 per core (16 on 8 cores): still full.
  s1Busy = 0.3;
  s1Load = [16, 16, 16];
  const m2 = message({ text: "<@UBOT> cpu 2", threadTs: "4101.2", ts: "4101.2" });
  await h.connects.receive("cl", { type: "message", message: m2 });
  await settle();
  assert.equal(at(m2), S2);

  // S quiet again (30%, 2 on 8 cores) weighs 0 + 1 against S2's 2 + 0: S.
  s1Load = [2, 2, 2];
  const m3 = message({ text: "<@UBOT> cpu 3", threadTs: "4101.3", ts: "4101.3" });
  await h.connects.receive("cl", { type: "message", message: m3 });
  await settle();
  assert.equal(at(m3), S);

  // Both full: never refused, the lighter of the two (S, no agent) takes it.
  s1Busy = 0.95;
  s2Busy = 0.95;
  const m4 = message({ text: "<@UBOT> cpu 4", threadTs: "4101.4", ts: "4101.4" });
  await h.connects.receive("cl", { type: "message", message: m4 });
  await settle();
  assert.equal(at(m4), S);
  assert.equal(h.rig.store.listSessions().length, 0);
  assert.ok(s1.rig.store.listSessions().length + s2.rig.store.listSessions().length >= 4);
  await close();
});

/// One station `H` starting: its config.json holds `entries`, its hub has connected those of `live` so far, and
/// `connectsReady` settles when the test says (agents.ts `start`). Another station's `connect.call` is asked of its bus.
function starting(entries: Json[]) {
  const dir = mkdtempSync(join(tmpdir(), "connect-call-ready-"));
  const inboxes = new Map<string, Inbox>();
  const live = new Map<string, ChatSurface>();
  const ready = Promise.withResolvers<void>();
  const slept: number[] = [];
  const deadline = Promise.withResolvers<void>();
  const connects = new WorkspaceConnects({
    data: dir,
    hub: () => ({ chatOf: (id: string) => live.get(id) }) as unknown as Hub,
    store: {} as never,
    config: { raw: () => ({ connects: entries }), updateSoon: async () => {} },
    bus: { ask: async () => { throw new Error("station unreachable"); }, on: (method, inbox) => void inboxes.set(method, inbox) },
    here: () => H,
    home: () => "ws",
    stations: (ws) => (ws === "ws" ? roster : []),
    names: () => null,
    sleep: (ms) => (slept.push(ms), deadline.promise),
    connectsReady: () => ready.promise,
    connectsReadyTimeoutMs: 15_000,
  });
  const surface = { channelName: async (c: string) => `#${c}` } as unknown as ChatSurface;
  const call = (id: string) => inboxes.get("connect.call")!(S, { method: "connect.call", connect: { id, origin: H }, op: "channel", args: ["C1"] }, "ws");
  return { connects, entries, live, ready, slept, deadline, surface, call, close: () => rm(dir, { recursive: true, force: true }) };
}

/// Whether `p` has settled by the time every queued microtask and I/O callback of now ran.
async function settledYet(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  await new Promise<void>((r) => setImmediate(r));
  return done;
}

test("a call of a connect asked while its station is still connecting its connects waits for them, then is answered", async () => {
  const t = starting([{ id: "cl", kind: "slack", enabled: true, workspace: "ws" }]);
  const answered = t.call("cl");
  assert.equal(await settledYet(answered), false, "it waits rather than refusing");
  assert.deepEqual(t.slept, [15_000], "bounded by the deadline");
  t.live.set("cl", t.surface);
  t.ready.resolve();
  assert.deepEqual(await answered, { result: "#C1" });
  // Connected: the next call is answered at once, with no wait.
  assert.deepEqual(await t.call("cl"), { result: "#C1" });
  assert.deepEqual(t.slept, [15_000]);
  await t.close();
});

test("a call of a connect not in config.json, of another workspace's or one turned off is refused at once, never waiting for the start", async () => {
  const t = starting([{ id: "off", kind: "slack", enabled: false, workspace: "ws" }, { id: "other", kind: "slack", enabled: true, workspace: "ws2" }]);
  for (const id of ["none", "off", "other"]) await assert.rejects(t.call(id), /that connect does not run on this station/, id);
  assert.deepEqual(t.slept, [], "nothing waited");
  await t.close();
});

test("a call of a connect that does not connect before the deadline is refused once it passes", async () => {
  const t = starting([{ id: "cl", kind: "slack", enabled: true, workspace: "ws" }]);
  const answered = t.call("cl");
  assert.equal(await settledYet(answered), false);
  t.deadline.resolve();
  await assert.rejects(answered, /that connect does not run on this station/);
  assert.deepEqual(t.slept, [15_000]);
  await t.close();
});

test("a call that waited is refused when its connect left config.json or its workspace meanwhile, though its surface is still here", async () => {
  for (const change of ["removed", "moved"] as const) {
    const t = starting([{ id: "cl", kind: "slack", enabled: true, workspace: "ws" }]);
    const answered = t.call("cl");
    assert.equal(await settledYet(answered), false);
    if (change === "removed") t.entries.splice(0, 1);
    else t.entries[0].workspace = "ws2";
    t.live.set("cl", t.surface);
    t.ready.resolve();
    await assert.rejects(answered, /that connect does not run on this station/, change);
    await t.close();
  }
});

test("once the station connected its connects, a call of one still not connected is refused at once, with no new wait", async () => {
  const t = starting([{ id: "cl", kind: "slack", enabled: true, workspace: "ws" }]);
  t.ready.resolve();
  await t.ready.promise;
  await assert.rejects(t.call("cl"), /that connect does not run on this station/);
  assert.deepEqual(t.slept, [], "nothing waited");
  await t.close();
});

test("multi-station allowlist with real peerCall: post-write timeouts and drops pin without failover, while pre-write timeouts and bare refusals fail over cleanly", async () => {
  const { h, s1, s2, close } = multiWorkspace({
    [S]: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, acceptAutoChats: true, load: { running: { turns: 1 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, S2];

  // Wire H -> S1 over real `peerCall` + `servePeer` on `memoryMesh`, so `peer.ts`'s `wrote` tracking and `mark` run for real.
  const mesh = memoryMesh();
  const bind = () => mesh.bind({ secretKey: randomBytes(32), alpns: [PEER_BYTES_ALPN, PEER_ALPN], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
  const [epH, epS1] = await Promise.all([bind(), bind()]);
  const cloudOf = (station: string, peers: string[]): any =>
    Object.assign(Object.create(Cloud.prototype), {
      state: { workspace: "ws", workspace_name: "ws", name: "", station, peers: peers.map((id) => ({ id })), revocations: [], joined: [] },
      lock: null,
      peersCurrent: true,
      relays: () => [],
    });

  let mode: "normal" | "post-write-timeout" | "post-write-stop" | "pre-write-timeout" = "normal";
  const serverConns: Connection[] = [];
  const origS1Handle = s1.bus.handle.bind(s1.bus);
  void (async () => {
    for (;;) {
      const conn = await epS1.accept();
      if (!conn) return;
      serverConns.push(conn);
      void servePeer(conn, cloudOf(epS1.id(), [epH.id()]), {
        handle: async (ws: string, _peer: string, req: Json) => {
          if (req?.method === "connect.event" && mode === "post-write-timeout") {
            // Run the event on S1 while holding the RPC answer past peerCall's answerMs.
            void origS1Handle(ws, H, req);
            await new Promise(() => {});
          }
          if (req?.method === "connect.event" && mode === "post-write-stop") {
            void origS1Handle(ws, H, req);
            for (const c of serverConns) c.close(0, STOPPING);
            await new Promise(() => {});
          }
          return origS1Handle(ws, H, req);
        },
      } as any).catch(() => {});
    }
  })();

  const proxiedH = new Proxy(epH, {
    get(e, prop) {
      if (prop === "connect") return async (...args: unknown[]) => {
        const conn = await (e.connect as (...a: unknown[]) => Promise<Connection>)(...args);
        return new Proxy(conn, {
          get(c, p) {
            if (p === "openBi" && mode === "pre-write-timeout") return () => new Promise(() => {});
            const v = (c as any)[p];
            return typeof v === "function" ? v.bind(c) : v;
          },
        });
      };
      const v = (e as any)[prop];
      return typeof v === "function" ? v.bind(e) : v;
    },
  });
  const callS1 = peerCall(proxiedH, cloudOf(epH.id(), [epS1.id()]), (id) => ({ id }), undefined, 50, { checkMs: 60_000 });
  const origAsk = h.bus.ask.bind(h.bus);
  h.bus.ask = async (station, request) => {
    if (station === S && request?.method === "connect.event") {
      return callS1(epS1.id(), "ws", request);
    }
    return origAsk(station, request);
  };

  try {
    // 1. Post-write timeout: S1 received and ran connect.event while H's peerCall timed out.
    mode = "post-write-timeout";
    const m1 = message({ text: "<@UBOT> heavy thread", threadTs: "5001.1", ts: "5001.2" });
    await assert.rejects(h.connects.receive("cl", { type: "message", message: m1 }), /peer request timed out/);
    await settle();
    assert.equal(h.rig.store.connectThreadStation("cl", m1.channel, m1.threadTs), S, "post-write timeout pins thread to S1");
    assert.equal(s1.rig.store.listSessions().length, 1, "S1 started the session");
    assert.equal(s2.rig.store.listSessions().length, 0, "S2 must NEVER start a duplicate session on post-write timeout");
    assert.equal(h.rig.store.listSessions().length, 0, "H must NEVER start a duplicate session on post-write timeout");

    // Companion duplicate / Slack redelivery routes ONLY to S1 and deduplicates to 1 session.
    mode = "normal";
    await h.connects.receive("cl", { type: "message", message: m1 });
    await settle();
    assert.equal(s1.rig.store.listSessions().length, 1);
    assert.equal(s2.rig.store.listSessions().length, 0);

    // 2. Post-write PeerStopped: S1 received the request then closed with STOPPING -> pins to S1, no failover.
    mode = "post-write-stop";
    const m2 = message({ text: "<@UBOT> peer stopped", threadTs: "5002.1", ts: "5002.1" });
    await assert.rejects(h.connects.receive("cl", { type: "message", message: m2 }), PeerStopped);
    await settle();
    assert.equal(h.rig.store.connectThreadStation("cl", m2.channel, m2.threadTs), S);
    assert.equal(s2.rig.store.listSessions().length, 0, "post-write PeerStopped must not fail over to S2");

    // 3. Pre-write openBi timeout (wrote === false): S1 never received bytes -> MUST fail over cleanly to S2!
    mode = "pre-write-timeout";
    const m3 = message({ text: "<@UBOT> pre-write timeout", threadTs: "5003.1", ts: "5003.1" });
    await h.connects.receive("cl", { type: "message", message: m3 });
    await settle();
    assert.equal(h.rig.store.connectThreadStation("cl", m3.channel, m3.threadTs), S2, "pre-write timeout fails over to S2");
    assert.ok(s2.rig.store.getSession(sessionKey(`cl@${H}`, m3.channel, m3.threadTs)));

    // 4. Error classification invariants.
    assert.equal(mayHaveTaken(new NoLink("dial failed")), false);
    assert.equal(mayHaveTaken(new Refused("retiring")), false);
    assert.equal(mayHaveTaken(new Refused("peer request timed out")), false, "bare callee read timeout never ran");
    assert.equal(mayHaveTaken(new Refused("peer request timed out; execution may have happened — query the same task key")), true, "relayed ambiguous failure pins");
    assert.equal(mayHaveTaken(new PeerGone()), false, "unmarked pre-write PeerGone fails over");
    assert.equal(mayHaveTaken(new PeerStopped()), false, "unmarked pre-write PeerStopped fails over");
    assert.equal(mayHaveTaken(new Error("peer request timed out; execution may have happened")), false, "unmarked plain Error fails over");
  } finally {
    await Promise.all([epH.close(), epS1.close()]);
    await close();
  }
});

test("single-station routing: relayed ambiguous timeout pins to target station without falling back locally to H", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const origHandle = s.bus.handle.bind(s.bus);
  s.bus.handle = async (ws, from, req) => {
    if (req?.method === "connect.event") {
      void origHandle(ws, from, req);
      throw new Refused("peer request timed out; execution may have happened — query the same task key");
    }
    return origHandle(ws, from, req);
  };
  const m = message({ text: "<@UBOT> single target slow", threadTs: "5101.1", ts: "5101.1" });
  await assert.rejects(h.connects.receive("cl", { type: "message", message: m }), /peer request timed out/);
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m.channel, m.threadTs), S);
  assert.equal(h.rig.store.listSessions().length, 0, "must not fall back to local H on timeout");
  assert.equal(s.rig.store.listSessions().length, 1, "S owns the single session");
  await close();
});

test("connect.event acknowledges early within acceptWaitMs when openSlackThread history fetch is slow, preventing RPC timeout and keeping thread serialized", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  // Re-wire S's connects with a controlled acceptWaitMs deadline so the test stays deterministic.
  const acceptDeadline = Promise.withResolvers<void>();
  const sConnects = new WorkspaceConnects({
    data: s.rig.dir,
    hub: () => s.rig.hub,
    store: s.rig.store,
    config: { raw: () => s.rig.raw, updateSoon: async (f) => f(s.rig.raw) },
    bus: s.bus,
    here: () => S,
    home: () => "ws",
    stations: (ws) => (ws === "ws" ? roster : []),
    names: () => null,
    sleep: () => acceptDeadline.promise,
    acceptWaitMs: 5_000,
  });
  s.connects = sConnects;
  // Re-point S's hub to the new remote connects instance.
  s.rig.hub = s.rig.newHub({ chats: (c) => sConnects.remote.surface(c) });

  // Simulate a mid-thread mention whose historical thread history fetch takes longer than acceptWaitMs.
  const historyGate = Promise.withResolvers<void>();
  const historyStarted = Promise.withResolvers<void>();
  h.rig.chat.earlier.set("5201.1", [
    { ts: "5201.1", user: "U1", text: "earlier with 4K PNG", fromBot: false, files: [{ id: "F1", name: "4k.png", size: 9_000_000, url: "https://files.example/4k.png" }] },
  ]);
  h.rig.chat.shared.set("F1", "png-bytes");
  const origHistory = h.rig.chat.history.bind(h.rig.chat);
  h.rig.chat.history = async (ref, before, limit) => {
    historyStarted.resolve();
    await historyGate.promise;
    return origHistory(ref, before, limit);
  };

  const m = message({ text: "<@UBOT> take over", threadTs: "5201.1", ts: "5201.2" });
  const receiving = h.connects.receive("cl", { type: "message", message: m });
  await historyStarted.promise;
  // acceptWaitMs elapses while history fetch is still in flight -> connect.event returns { ok: true } early.
  acceptDeadline.resolve();
  await receiving;

  assert.equal(h.rig.store.connectThreadStation("cl", m.channel, m.threadTs), S, "pinned to S before history finished");
  assert.equal(h.rig.store.listSessions().length, 0, "never fell back to H");

  // Companion duplicate event arrives while history fetch is still in flight: routes to S and also returns promptly.
  await h.connects.receive("cl", { type: "message", message: m });
  // Now let history complete and drain S's thread queue.
  historyGate.resolve();
  await s.rig.hub.drained(`cl@${H}`, m.channel, m.threadTs);
  await settle();

  const key = sessionKey(`cl@${H}`, m.channel, m.threadTs);
  assert.ok(s.rig.store.getSession(key), "S finished creating the session");
  assert.equal(s.rig.store.listSessions().length, 1, "exactly one session on S");
  const thread = s.rig.store.threadAt("slack:T1", m.channel, m.threadTs)!;
  assert.deepEqual(s.rig.said(thread.id).map((x) => x.text), ["earlier with 4K PNG", "<@UBOT> take over"]);
  assert.deepEqual(h.rig.chat.downloads, [], "historical attachment deferred during openSlackThread");
  // Agent on S fetches the historical attachment on demand across the mesh via chat_history { fetch }.
  const fetched = await s.rig.call(key, "chat_history", { to: `${m.channel}/${m.threadTs}`, fetch: ["F1"] });
  assert.deepEqual(h.rig.chat.downloads, ["F1"], "origin downloaded once on demand");
  assert.ok(fetched.includes("4k.png"), fetched);
  assert.equal(s.rig.said(thread.id)[0]!.attachments.length, 1, "historical attachment attached after on-demand fetch");

  // Remote download failure must NOT produce an unhandledRejection on origin and must clean up downloadFlights so retry succeeds.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    h.rig.chat.earlier.set("5202.1", [
      { ts: "5202.1", user: "U1", text: "with missing file", fromBot: false, files: [{ id: "FFAIL", name: "fail.bin", size: 4, url: "https://files.example/fail.bin" }] },
    ]);
    const mFail = message({ text: "<@UBOT> check fail", threadTs: "5202.1", ts: "5202.2" });
    await h.connects.receive("cl", { type: "message", message: mFail });
    await s.rig.hub.drained(`cl@${H}`, mFail.channel, mFail.threadTs);
    await settle();
    const failKey = sessionKey(`cl@${H}`, mFail.channel, mFail.threadTs);
    const errRes = await s.rig.call(failKey, "chat_history", { to: `${mFail.channel}/${mFail.threadTs}`, fetch: ["FFAIL"] });
    assert.ok(errRes.includes("missing_scope"), errRes);
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0, "remote download rejection must never leak unhandledRejection");
    // Retry once available: flight entry was cleaned up so the second fetch succeeds.
    h.rig.chat.shared.set("FFAIL", "recovered");
    const okRes = await s.rig.call(failKey, "chat_history", { to: `${mFail.channel}/${mFail.threadTs}`, fetch: ["FFAIL"] });
    assert.ok(okRes.includes("fail.bin"), okRes);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  await close();
});

test("connect.event on a quieted (retiring) station refuses immediately before learning, letting allowlist fail over cleanly", async () => {
  const { h, s1, s2, close } = multiWorkspace({
    [S]: () => ({ sessions: true, load: { running: { turns: 0 }, memory: { totalBytes: 100, availableBytes: 90 } } }),
    [S2]: () => ({ sessions: true, load: { running: { turns: 1 }, memory: { totalBytes: 100, availableBytes: 50 } } }),
  });
  h.rig.raw.connects.find((c: Json) => c.id === "cl").stations = [S, S2];
  // Wrap S1's handler errors as Refused (matching real mesh/peer.ts).
  const origHandle = s1.bus.handle.bind(s1.bus);
  s1.bus.handle = async (ws, from, req) => {
    try {
      return await origHandle(ws, from, req);
    } catch (e) {
      throw new Refused((e as Error).message);
    }
  };
  await s1.rig.hub.quiet("ws");
  const m = message({ text: "<@UBOT> retiring primary", threadTs: "5301.1", ts: "5301.1" });
  await h.connects.receive("cl", { type: "message", message: m });
  await settle();
  assert.equal(h.rig.store.connectThreadStation("cl", m.channel, m.threadTs), S2);
  assert.equal(s1.rig.store.listSessions().length, 0);
  assert.ok(s2.rig.store.getSession(sessionKey(`cl@${H}`, m.channel, m.threadTs)));
  await close();
});

test("connect.event retries once on PeerStopped during peer handover without posting stationAway", async () => {
  const { h, s, close } = workspace();
  h.rig.raw.connects.find((c: Json) => c.id === "cl").station = S;
  const first = message({ text: "<@UBOT> start on S", threadTs: "5401.1", ts: "5401.1" });
  await h.connects.receive("cl", { type: "message", message: first });
  await settle();
  const thread = s.rig.store.threadAt("slack:T1", first.channel, first.threadTs)!;
  assert.ok(thread);

  // Simulate peer handover closing the cached connection with PeerStopped on the first forward attempt,
  // while the successor process answers on the freshly dialed retry.
  const origAsk = h.bus.ask.bind(h.bus);
  let eventCalls = 0;
  h.bus.ask = async (station, request) => {
    if (station === S && request?.method === "connect.event") {
      eventCalls++;
      if (eventCalls === 1) throw new PeerStopped();
    }
    return origAsk(station, request);
  };
  const postedBefore = h.rig.chat.texts().length;
  await h.connects.receive("cl", { type: "message", message: reply(first, "5401.2", "during handover", { addressed: false }) });
  await settle();
  assert.equal(eventCalls, 2, "idempotent connect.event retries once on PeerStopped");
  assert.deepEqual(s.rig.said(thread.id).map((m) => m.text), ["<@UBOT> start on S", "during handover"]);
  assert.equal(h.rig.chat.texts().length, postedBefore, "must not post stationAway when retry succeeds");

  // Non-idempotent loginCode must NOT be retried on PeerStopped.
  let loginCalls = 0;
  h.bus.ask = async (station, request) => {
    if (station === S && request?.method === "connect.event") {
      loginCalls++;
      throw new PeerStopped();
    }
    return origAsk(station, request);
  };
  await h.connects.receive("cl", { type: "loginCode", channel: first.channel, threadTs: first.threadTs, ts: "5401.3", user: "U1", code: "123456" });
  assert.equal(loginCalls, 1, "loginCode must not retry on PeerStopped");
  await close();
});


test("ACP connects require one bound profile and an explicit change starts a new runtime session", async () => {
  const { s, close } = workspace();
  const viewer = { sub: "u1", email: "a@example.com", name: "Ada", role: "owner" as const, workspace: "ws", home: true, device: "d1" };
  const hub = s.rig.hub;
  const raw = s.rig.raw;
  for (const id of ["acp-one", "acp-two"]) {
    raw.profiles.push({ id, name: id, runtime: "acp", home: "homes/" + id, access: { kind: "env" }, acp: { command: "fixture" } });
  }
  const edits = connectEdits({
    config: { raw: () => raw, updateSoon: async (f: (r: Json) => void) => f(raw) } as never,
    data: s.rig.dir, hub: () => hub, overview: () => ({}), entry: () => undefined,
    decisionModels: () => [{ id: "decision-fixture" }],
  });
  const req = { viewer, lang: "en", path: "/connects/cm-acp" } as never;
  const one = { runtime: "acp", profile: "acp-one" };
  try {
    await edits.putConnect(req, "cm-acp", { kind: "comma", bind: one });
    for (const binding of [
      { bind: { runtime: "acp", profile: null } },
      { workerBind: { runtime: "acp" } },
      { workerBind: { runtime: "acp", profiles: ["acp-one", "acp-two"] } },
      { bind: { auto: { decisionModel: "decision-fixture", tiers: { high: { runtime: "acp" } } } } },
    ]) {
      await assert.rejects(() => edits.putConnect(req, "cm-acp", binding), /ACP connect must bind exactly one profile/);
    }
    const config = hub.config();
    const connect = config.connects.find((c) => c.id === "cm-acp")!;
    assert.ok(connect);
    const unbound = { ...connect, bind: { runtime: "acp" as const } };
    await assert.rejects(hub.createSession(config, "acp-unbound", unbound, "all", null, null, null), /ACP connect must bind/);
    const disabled = { ...config, profiles: config.profiles.map((p) => p.id === "acp-one" ? { ...p, enabled: false } : p) };
    await assert.rejects(hub.createSession(disabled, "acp-disabled", connect, "all", null, null, null), /ACP connect must bind/);
    const key = "cm-acp:session";
    await hub.createSession(config, key, connect, "all", null, null, null);
    assert.deepEqual(hub.store.getSession(key)?.profiles, ["acp-one"]);
    assert.equal(hub.store.getSession(key)?.profilePinned, true);
    const old = "acp1:00112233-4455-4677-8899-aabbccddeeff:acp-one:b64:MQ";
    hub.store.setRuntimeSessionId(key, old);
    hub.store.setSessionModel(key, "vendor/old-model", "high");
    hub.store.setSessionContextBefore(key, 2048);
    await configure(hub, key, { profile: "acp-two" });
    const row = hub.store.getSession(key)!;
    assert.equal(row.profile, "acp-two");
    assert.deepEqual(row.profiles, ["acp-two"]);
    assert.equal(row.profilePinned, true);
    assert.equal(row.runtimeSessionId, null);
    assert.equal(row.contextBefore, null);
    assert.equal(row.model, null);
    assert.equal(row.effort, null);
    assert.equal(hub.store.ranOn(key, old), "acp-one");
    assert.throws(() => hub.accounts.change(key, { repick: true }), /ACP/);
  } finally { await close(); }
});
