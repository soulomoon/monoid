// A Comma Task Comma asks one station's connect to run on another station of the workspace (`task.invite`
// `start.station`): the connect's station hands it there (`comma.task`), that station's session asks Comma through it
// (`comma.task_back`), and the connect's station keeps how far Comma gave it. Two stations' hubs with scripted runtimes,
// a stand-in for Comma's connector socket, and the mesh between them as the two stations' handlers (module.ts).
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { TASK, TASK_BACK } from "../src/comma/peer.ts";
import { RelayedTasks } from "../src/comma/relayed.ts";
import { CommaSurface } from "../src/comma/surface.ts";
import { CommaTasks, threadTsOf } from "../src/comma/tasks.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { candidates as modelsRun } from "../src/sessions/model-choice.ts";
import { Rig, settle } from "./hub-fakes.ts";

type Json = any;

/// Comma's connector socket: the requests the station asked (answered by `answer`, which may ask the station in turn),
/// and requests sent down with their answers.
class FakeComma {
  readonly server: Server;
  readonly wss = new WebSocketServer({ noServer: true });
  base = "";
  socket: WebSocket | null = null;
  asked: Json[] = [];
  answer: (request: Json) => Json | Promise<Json> = () => ({});
  private replies = new Map<string, Json>();
  private waiters: (() => void)[] = [];
  private n = 0;

  constructor() {
    this.server = createServer((_req, res) => res.writeHead(404).end());
    this.server.on("upgrade", (req, socket, head) => {
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.socket = ws;
        ws.on("message", (data) => {
          const f = JSON.parse(String(data));
          if (f.type === "request") {
            this.asked.push(f);
            void Promise.resolve(this.answer(f)).then((result) => ws.send(JSON.stringify({ id: f.id, type: "response", result })));
          } else if (f.type === "response" || f.type === "error") this.replies.set(f.id, f);
          this.tell();
        });
        ws.send(JSON.stringify({ type: "connected", connector_run_id: "run_1", device_id: "dev_1" }));
        this.tell();
      });
    });
  }

  static async start(): Promise<FakeComma> {
    const fake = new FakeComma();
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    fake.base = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    return fake;
  }

  async request(method: string, params: Json): Promise<Json> {
    const id = `req-${++this.n}`;
    this.socket!.send(JSON.stringify({ id, type: "request", method, params }));
    await this.until(() => this.replies.has(id));
    return this.replies.get(id);
  }

  of(method: string): Json[] {
    return this.asked.filter((f) => f.method === method).map((f) => f.params);
  }

  async until(f: () => boolean) {
    while (!f()) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 20);
      });
    }
  }

  private tell() {
    for (const w of this.waiters.splice(0)) w();
  }

  async close() {
    this.socket?.terminate();
    this.wss.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const WS = "ws_1";
const RELAY = "st_relay";
const TARGET = "st_target";

test("a Comma Task asked to run on another station of the workspace runs there: invited, put, posted and asked back through the connect's station, its progress kept there, left; other stations and Tasks refused", async () => {
  const fake = await FakeComma.start();
  const relay = new Rig();
  const target = new Rig();
  const dir = mkdtempSync(join(tmpdir(), "comma-relay-"));
  const relayTasks = new CommaTasks(join(dir, "relay-tasks.json"));
  const targetFile = join(dir, "target-tasks.json");
  // Only `dsh` is missing on the target: a Task asked to run it there is refused there.
  const members = new Set([RELAY, TARGET]);
  // The mesh: each station's handler as module.ts registers it, the asking station the peer it hears.
  let relaySurface: CommaSurface;
  let relayed: RelayedTasks;
  const mesh = async (from: string, to: string, request: Json): Promise<Json> => {
    if (!members.has(from) || request.workspace !== WS) throw new Error("station is outside this workspace");
    if (to === TARGET && request.method === TASK) return await relayed.serve(from, request.workspace, request.connect, request.op, request.params);
    if (to === RELAY && request.method === TASK_BACK) {
      assert.equal(request.connect, "cm");
      return await relaySurface.answerBack(from, request.workspace, request.op, request.params);
    }
    throw new Error("no such request");
  };
  const peers = {
    self: () => RELAY,
    check: (station: string) => {
      if (!members.has(station) || station === RELAY) throw new Error("station is outside this workspace");
    },
    ask: (station: string, op: string, params: Json) => mesh(RELAY, station, { method: TASK, workspace: WS, connect: "cm", op, params }),
  };
  const makeRelay = () => new CommaSurface({
    connect: "cm", server: fake.base, token: "salix_conn_test123", name: "relay", workspace: WS, tasks: relayTasks, store: relay.store,
    models: () => relay.hub.modelsFor("cm"), peers,
  });
  const makeTarget = (tasks: CommaTasks) => new RelayedTasks({
    tasks, store: target.store,
    models: (ws) => modelsRun(target.hub.profilesIn(ws), null),
    within: (ws) => ws === WS,
    receive: (connect, event) => target.hub.receive(connect, event),
    ask: (station, request) => mesh(TARGET, station, request),
  });
  let targetTasks = new CommaTasks(targetFile);
  relayed = makeTarget(targetTasks);
  relaySurface = makeRelay();
  // The target's hub has the relayed connects besides config.json's, as the agents' `connects` give them.
  const targetBase = hubConfig(target.raw, target.dir);
  Object.defineProperty(target, "config", { get: () => ({ ...targetBase, connects: [...targetBase.connects, ...relayed.connects()] }) });
  let seq = 10;
  const posted: Json[] = [];
  fake.answer = async (f) => {
    if (f.method === "task.post") {
      // Comma reads the files of a post while it waits for it: from the station whose connect it is.
      for (const file of f.params.files ?? []) {
        const part = await fake.request("task.posted_file", { task: f.params.task, key: f.params.key, index: file.index, offset: 0 });
        posted.push(part.result);
      }
      return { seq: ++seq };
    }
    if (f.method === "task.file") return { name: "a.txt", size: 5, offset: f.params.offset, data: Buffer.from("hello").toString("base64") };
    return {};
  };
  try {
    relay.edit((raw) => raw.connects.push({ id: "cm", kind: "comma", workspace: WS, comma: { server: fake.base, token: "salix_conn_test123" }, bind: { runtime: "claude" } }));
    await relay.hub.shutdown();
    relay.hub = relay.newHub({ chats: (id) => (id === "cm" ? relaySurface : undefined) });
    await target.hub.shutdown();
    target.hub = target.newHub({ chats: (id) => relayed.surface(id) });
    await relaySurface.start((e) => relay.hub.receive("cm", e));
    await fake.until(() => fake.of("task.hello").length === 1);

    // Invited to run on the target: that station's session, kept here as handed there.
    const ts = threadTsOf("cnv_1");
    const key = `cm@${RELAY}:TASK:${ts}`;
    const invited = await fake.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude", station: TARGET } });
    assert.deepEqual(invited.result, { session: key, thread: `TASK/${ts}` });
    assert.equal(relayTasks.get("cm", "cnv_1")?.targetStation, TARGET);
    assert.deepEqual(targetTasks.relayedConnects(), [{ connect: `cm@${RELAY}`, relayStation: RELAY, workspace: WS, runtime: "claude" }]);
    // The same again is the same Task there; another station for it, or one not of the workspace, is refused.
    assert.deepEqual((await fake.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude", station: TARGET } })).result, invited.result);
    assert.match((await fake.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", station: "st_other" } })).error, /another station/);
    assert.match((await fake.request("task.invite", { task: "cnv_2", start: { requester: "u_ada", station: "st_other" } })).error, /outside this workspace/);
    assert.equal(relayTasks.get("cm", "cnv_2"), null);
    // A runtime the target does not run is refused by it, and nothing is kept of it on either.
    assert.match((await fake.request("task.invite", { task: "cnv_3", start: { requester: "u_ada", runtime: "dsh", station: TARGET } })).error, /dsh/);
    assert.equal(relayTasks.get("cm", "cnv_3"), null);
    // None named: the connect's own runtime, asked of the target.
    await fake.request("task.invite", { task: "cnv_4", start: { requester: "u_ada", station: TARGET } });
    assert.equal(targetTasks.get(`cm@${RELAY}`, "cnv_4")?.start.runtime, "claude");
    // Its own station named: here, as ever.
    const here = await fake.request("task.invite", { task: "cnv_5", start: { requester: "u_ada", runtime: "claude", station: RELAY } });
    assert.equal(here.result.session, `cm:TASK:${threadTsOf("cnv_5")}`);
    assert.equal(relayTasks.get("cm", "cnv_5")?.targetStation, undefined);

    assert.equal((await fake.request("task.status", { task: "cnv_1" })).result.state, "idle");
    const put = await fake.request("task.put", {
      task: "cnv_1", through: 2,
      messages: [
        { seq: 1, author: { kind: "agent", id: "router", name: "Router" }, text: "请看下登录页" },
        { seq: 2, author: { kind: "person", id: "u_ada", name: "Ada" }, text: "附件在这", files: [{ index: 0, name: "a.txt", size: 5 }] },
      ],
    });
    assert.deepEqual(put.result, { through: 2 });
    await settle();
    // Heard on the target, in its own session; nothing of it on the connect's station but how far it was given.
    assert.equal(target.session(key).ws, WS);
    assert.equal(relay.store.getSession(key), null);
    assert.equal(relayTasks.get("cm", "cnv_1")?.fetched, 2);
    assert.equal(targetTasks.get(`cm@${RELAY}`, "cnv_1")?.fetched, 2);
    const thread = target.store.threadAt(`comma:cm@${RELAY}`, "TASK", ts)!;
    assert.deepEqual(target.said(thread.id).map((m) => [m.author, m.text]), [["agent:router", "请看下登录页"], ["u_ada", "附件在这"]]);

    // A file of a Message is read from Comma through the connect's station.
    const surface = relayed.surface(`cm@${RELAY}`)!;
    const file = { id: "cnv_1:2-0", name: "a.txt", size: 5, url: `comma:${JSON.stringify({ task: "cnv_1", session: key, seq: 2, index: 0 })}` };
    assert.equal(Buffer.from(await surface.download!(file)).toString(), "hello");
    assert.deepEqual(fake.of("task.file").map((p) => [p.task, p.session, p.seq, p.index]), [["cnv_1", key, 2, 0]]);

    // What the agent says there goes into the Task through the connect's station, and Comma reads a post's files there.
    target.claude.last().reads();
    const answer = await target.call(key, "chat_post", { to: `TASK/${ts}`, text: "看完了", kind: "need_human", need: "看看对不对" });
    assert.ok(answer.startsWith(`Posted to TASK/${ts}`), answer);
    assert.deepEqual(fake.of("task.post").map((p) => [p.task, p.session, p.text]), [["cnv_1", key, "看完了"]]);
    assert.equal(target.store.messageAt(thread.id, "11.000000")?.text, "看完了");
    const attachment = join(dir, "shot.png");
    writeFileSync(attachment, "png!!");
    await surface.post({ channel: "TASK", threadTs: ts }, "截图", [{ name: "shot.png", path: attachment, size: 5 } as Json]);
    assert.deepEqual(posted.map((p) => [p.name, Buffer.from(p.data, "base64").toString()]), [["shot.png", "png!!"]]);
    surface.standsAt!({ channel: "TASK", threadTs: ts }, { kind: "done", words: "完成" });
    await fake.until(() => fake.of("task.post").some((p) => p.declared === "all_done"));

    // Another station of the workspace, or the target for a Task it does not run, asks nothing of Comma.
    await assert.rejects(relaySurface.answerBack("st_other", WS, "task.post", { task: "cnv_1", text: "x" }), /no such Task/);
    await assert.rejects(relaySurface.answerBack(TARGET, WS, "task.post", { task: "cnv_5", text: "x" }), /no such Task/);
    await assert.rejects(relaySurface.answerBack(TARGET, "ws_other", "task.post", { task: "cnv_1", text: "x" }), /not of this workspace/);
    await assert.rejects(relaySurface.answerBack(TARGET, WS, "task.say", { task: "cnv_1", text: "x" }), /no such request/);
    // And Comma's other requests are not another station's to ask.
    await assert.rejects(relayed.serve(RELAY, WS, "cm", "task.read", {}), /no such request/);
    await assert.rejects(relayed.serve(RELAY, "ws_other", "cm", "task.status", { task: "cnv_1" }), /another workspace/);

    // The connect's station connects again: Comma hears how far it has each Task, those it runs elsewhere too.
    await relaySurface.stop();
    relaySurface = makeRelay();
    relay.hub = relay.newHub({ chats: (id) => (id === "cm" ? relaySurface : undefined) });
    await relaySurface.start((e) => relay.hub.receive("cm", e));
    await fake.until(() => fake.of("task.hello").length === 2);
    assert.deepEqual(fake.of("task.hello")[1].tasks.find((t: Json) => t.task === "cnv_1"), { task: "cnv_1", fetched: 2 });

    // The target restarts: its relayed connect and its surface are there again from what it kept, before anything comes.
    await targetTasks.written();
    targetTasks = new CommaTasks(targetFile);
    relayed = makeTarget(targetTasks);
    assert.deepEqual(relayed.connects().map((c) => [c.id, c.kind, c.workspace]), [[`cm@${RELAY}`, "comma", WS]]);
    relayed.surface(`cm@${RELAY}`)!.standsAt!({ channel: "TASK", threadTs: ts }, { kind: "need", words: "等你" });
    await fake.until(() => fake.of("task.post").some((p) => p.declared === "need_help"));

    // Left: here at once, and there; the Task is gone for Comma.
    assert.deepEqual((await fake.request("task.leave", { task: "cnv_1" })).result, {});
    assert.equal(relayTasks.get("cm", "cnv_1")?.left, true);
    assert.equal(targetTasks.get(`cm@${RELAY}`, "cnv_1")?.left, true);
    assert.equal(typeof target.store.threadSessions(thread.id).find((m) => m.session === key)?.leftAt, "number");
    assert.equal((await fake.request("task.status", { task: "cnv_1" })).result.state, "gone");
    assert.deepEqual((await fake.request("task.put", { task: "cnv_1", messages: [] })).result, { gone: true });
    await assert.rejects(relaySurface.answerBack(TARGET, WS, "task.post", { task: "cnv_1", text: "x" }), /no such Task/);
  } finally {
    await relaySurface!.stop();
    await relay.close();
    await target.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Task whose station does not answer: its status says so, and leaving it still leaves it on the connect's station", async () => {
  const fake = await FakeComma.start();
  const relay = new Rig();
  const dir = mkdtempSync(join(tmpdir(), "comma-relay-down-"));
  const tasks = new CommaTasks(join(dir, "tasks.json"));
  let up = true;
  const surface = new CommaSurface({
    connect: "cm", server: fake.base, token: "salix_conn_test123", name: "relay", workspace: WS, tasks, store: relay.store,
    models: () => [{ runtime: "claude", model: null }],
    peers: {
      self: () => RELAY,
      check: () => {},
      ask: async (_station, op) => {
        if (!up) throw new Error("that station is not reachable");
        return op === "task.invite" ? { session: "s", thread: "TASK/1.000000" } : {};
      },
    },
  });
  try {
    await surface.start(async () => {});
    await fake.until(() => fake.of("task.hello").length === 1);
    await fake.request("task.invite", { task: "cnv_1", start: { requester: "u", station: TARGET } });
    up = false;
    assert.match((await fake.request("task.status", { task: "cnv_1" })).error, /did not answer.*not reachable/);
    assert.match((await fake.request("task.put", { task: "cnv_1", through: 3, messages: [] })).error, /not reachable/);
    assert.equal(tasks.get("cm", "cnv_1")?.fetched, 0);
    assert.deepEqual((await fake.request("task.leave", { task: "cnv_1" })).result, {});
    assert.equal(tasks.get("cm", "cnv_1")?.left, true);
  } finally {
    await surface.stop();
    await relay.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
