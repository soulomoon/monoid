// A Comma Task Comma asks one host's connect to run on the other host of the workspace (`task.invite` `start.station`,
// station/src/comma/relayed.ts): handed there over real loopback iroh (`comma.task`), its session's posts and where its
// turn stands asked of Comma back through the connect's host (`comma.task_back`), Comma reading a post's files there,
// how far Comma gave it kept on the connect's host (`task.hello` after a reconnect), its status asked there, left; a
// station outside the workspace refused. Under scripts/native.ts run (mesh runner), as connects-relay.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import wsPkg from "../../../../station/node_modules/ws/index.js";
import { closers, given, pair, readJson, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
const { WebSocketServer } = wsPkg;

setupRetireHarness();

type Json = any;

/// Comma's connector socket: requests the station asked (answered by `answer`), and requests sent down.
async function fakeComma() {
  const asked: Json[] = [];
  const replies = new Map<string, Json>();
  let socket: any = null;
  let n = 0;
  let answer: (f: Json) => Json | Promise<Json> = () => ({});
  const server = createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, s, head) => wss.handleUpgrade(req, s, head, (ws: any) => {
    socket = ws;
    ws.on("message", (data: Buffer) => {
      const f = JSON.parse(String(data));
      if (f.type === "request") {
        asked.push(f);
        void Promise.resolve(answer(f)).then((result) => ws.send(JSON.stringify({ id: f.id, type: "response", result })));
      } else if (f.type === "response" || f.type === "error") replies.set(f.id, f);
      else if (f.type === "heartbeat") ws.send(JSON.stringify({ type: "heartbeat" }));
    });
    ws.send(JSON.stringify({ type: "connected", connector_run_id: "run_1", device_id: "dev_1" }));
  }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { socket?.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  const of = (method: string) => asked.filter((f) => f.method === method).map((f) => f.params);
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    of,
    set answer(f: (f: Json) => Json | Promise<Json>) { answer = f; },
    connected: () => socket !== null && socket.readyState === 1,
    drop: () => { socket?.terminate(); socket = null; },
    request: async (method: string, params: Json, log: () => string) => {
      const id = `req-${++n}`;
      socket.send(JSON.stringify({ id, type: "request", method, params }));
      return await given(`Comma's ${method} answered`, () => replies.get(id) ?? null, log);
    },
  };
}

test("a Comma Task asked to run on the other host runs there, asks Comma through the connect's host, and is left there", { skip, timeout: 180_000 }, async () => {
  const comma = await fakeComma();
  let seq = 10;
  const postedFiles: string[] = [];
  comma.answer = async (f) => {
    if (f.method === "task.post") {
      for (const file of f.params.files ?? []) {
        const part = await comma.request("task.posted_file", { task: f.params.task, key: f.params.key, index: file.index, offset: 0 }, () => "");
        postedFiles.push(Buffer.from(String(part.result?.data ?? ""), "base64").toString());
      }
      return { seq: ++seq };
    }
    return {};
  };
  const profile = (home: string) => ({ id: "cc", runtime: "claude", home, models: ["claude-opus-5-5"], access: { kind: "anthropic-api", key: "fixture-only" } });
  const connect = { id: "cm", kind: "comma", enabled: true, bind: { runtime: "claude", profile: "cc" }, comma: { server: comma.base, token: "salix_conn_test123" } };
  const { a, b, stations: [relay, target], store } = await pair(["relay", "target"], [
    { language: "en", profiles: [profile("homes/r")], connects: [connect], maxNudges: 0 },
    { language: "en", profiles: [profile("homes/t")], maxNudges: 0 },
  ]);
  const log = () => `${relay.err().slice(-1500)}\n---\n${target.err().slice(-1500)}`;
  await given("Comma connected", () => comma.of("task.hello").length > 0 || null, log);

  // Invited to run on the target: its session there, kept on the relay as handed there.
  const ts = (await import("../../../../station/src/comma/tasks.ts")).threadTsOf("cnv_1");
  const key = `cm@${a.id}:TASK:${ts}`;
  const invited = await comma.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude", station: b.id } }, log);
  assert.deepEqual(invited.result, { session: key, thread: `TASK/${ts}` }, JSON.stringify(invited));
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.targetStation, b.id);
  assert.equal(readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_1.relayStation, a.id);
  // A station of no workspace of the relay's is refused, and nothing is kept of it.
  assert.match((await comma.request("task.invite", { task: "cnv_2", start: { requester: "u_ada", station: "f".repeat(64) } }, log)).error, /outside this workspace/);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_2, undefined);
  assert.equal((await comma.request("task.status", { task: "cnv_1" }, log)).result?.state, "idle");

  // Put: heard on the target, whose agent posts and ends its turn into the Task through the relay.
  const put = await comma.request("task.put", { task: "cnv_1", through: 1, messages: [{ seq: 1, author: { kind: "person", id: "u_ada", name: "Ada" }, text: "看下登录页" }] }, log);
  assert.deepEqual(put.result, { through: 1 }, JSON.stringify(put));
  await given("the target's agent posted into the Task", () => comma.of("task.post").find((p) => p.text === "target-reply-1") ?? null, log);
  const post = comma.of("task.post").find((p) => p.text === "target-reply-1");
  assert.deepEqual([post.task, post.session], ["cnv_1", key]);
  const tdb = store(b.data);
  assert.ok(tdb.getSession(key), "the session is the target's");
  assert.equal(store(a.data).getSession(key), null);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.fetched, 1);

  // The relay connects again: Comma hears how far it has the Task it runs elsewhere.
  comma.drop();
  await given("Comma heard again", () => (comma.of("task.hello").length > 1 && comma.of("task.hello").at(-1)) || null, log);
  assert.deepEqual(comma.of("task.hello").at(-1).tasks.find((t: Json) => t.task === "cnv_1"), { task: "cnv_1", fetched: 1 });

  // Left: on the relay at once, and there; gone for Comma after.
  assert.deepEqual((await comma.request("task.leave", { task: "cnv_1" }, log)).result, {});
  await given("left on the target", () => readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_1.left === true || null, log);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.left, true);
  assert.equal((await comma.request("task.status", { task: "cnv_1" }, log)).result?.state, "gone");
  assert.deepEqual((await comma.request("task.put", { task: "cnv_1", messages: [] }, log)).result, { gone: true });
  assert.deepEqual(postedFiles, []);
});
