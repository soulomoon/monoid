// A Comma Task Comma asks one host's connect to run on the other host of the workspace (`task.invite` `start.station`,
// station/src/comma/relayed.ts): handed there over real loopback iroh (`comma.task`), its session's posts and where its
// turn stands asked of Comma back through the connect's host (`comma.task_back`), Comma reading a post's files there,
// how far Comma gave it kept on the connect's host (`task.hello` after a reconnect), its status asked there, left; a
// station outside the workspace refused. Under scripts/native.ts run (mesh runner), as connects-relay.test.ts.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import wsPkg from "../../../../station/node_modules/ws/index.js";
import { binOf, closers, given, pair, readJson, rows, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
const { WebSocketServer } = wsPkg;

setupRetireHarness();

type Json = any;

function mcpCall(port: number, token: string, name: string, args: Json): Promise<{ status: number; json: Json; text: string }> {
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": String(Buffer.byteLength(payload)) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: Json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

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
  const postedFiles: [string, string][] = [];
  comma.answer = async (f) => {
    if (f.method === "task.post") {
      for (const file of f.params.files ?? []) {
        const part = await comma.request("task.posted_file", { task: f.params.task, key: f.params.key, index: file.index, offset: 0 }, () => "");
        postedFiles.push([String(part.result?.name ?? ""), Buffer.from(String(part.result?.data ?? ""), "base64").toString()]);
      }
      return { seq: ++seq };
    }
    if (f.method === "task.file") {
      const off = Number(f.params?.offset ?? 0);
      const chunk = off === 0 ? "hel" : "lo";
      return { name: "a.txt", size: 5, offset: off, data: Buffer.from(chunk).toString("base64") };
    }
    return {};
  };
  const targetBin = binOf("target-reply");
  const claudePath = join(targetBin, "claude");
  const origClaude = readFileSync(claudePath, "utf8");
  assert.ok(origClaude.includes(`"kind":"all_done","done":"replied turn '"$n"'"`), "fake claude template changed");
  writeFileSync(
    claudePath,
    origClaude
      .replace(`"kind":"all_done","done":"replied turn '"$n"'"`, `'"$st"'`)
      .replace(
        `/usr/bin/curl -s -X POST "$url"`,
        `if [ "$n" = "2" ]; then st='"kind":"need_human","need":"等你"'; else st='"kind":"all_done","done":"replied turn '"$n"'"'; fi\n  /usr/bin/curl -s -X POST "$url"`,
      ),
  );
  const profile = (home: string) => ({ id: "cc", runtime: "claude", home, models: ["claude-opus-5-5"], access: { kind: "anthropic-api", key: "fixture-only" } });
  const connect = { id: "cm", kind: "comma", enabled: true, bind: { runtime: "claude", profile: "cc" }, comma: { server: comma.base, token: "salix_conn_test123" } };
  const { a, b, stations: [relay, target], start, store } = await pair(["relay", "target"], [
    { language: "en", profiles: [profile("homes/r")], connects: [connect], maxNudges: 0 },
    { language: "en", profiles: [profile("homes/t")], disabledRuntimes: ["dsh"], maxNudges: 0 },
  ], [{}, { PATH: targetBin }]);
  let targetCur = target;
  const log = () => `${relay.err().slice(-1500)}\n---\n${targetCur.err().slice(-1500)}`;
  await given("Comma connected", () => comma.of("task.hello").length > 0 || null, log);

  // Invited to run on the target: its session there, kept on the relay as handed there.
  const { threadTsOf } = await import("../../../../station/src/comma/tasks.ts");
  const ts = threadTsOf("cnv_1");
  const key = `cm@${a.id}:TASK:${ts}`;
  const invited = await comma.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude", station: b.id } }, log);
  assert.deepEqual(invited.result, { session: key, thread: `TASK/${ts}` }, JSON.stringify(invited));
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.targetStation, b.id);
  assert.equal(readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_1.relayStation, a.id);
  // Re-inviting the same task to the same station is idempotent; inviting it to another station is refused.
  assert.deepEqual((await comma.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", runtime: "claude", station: b.id } }, log)).result, invited.result);
  assert.match((await comma.request("task.invite", { task: "cnv_1", start: { requester: "u_ada", station: "f".repeat(64) } }, log)).error, /another station/);
  // A station of no workspace of the relay's is refused, and nothing is kept of it.
  assert.match((await comma.request("task.invite", { task: "cnv_2", start: { requester: "u_ada", station: "f".repeat(64) } }, log)).error, /outside this workspace/);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_2, undefined);
  // Unsupported runtime on target (`dsh`) is refused and nothing is kept on either station.
  assert.match((await comma.request("task.invite", { task: "cnv_3", start: { requester: "u_ada", runtime: "dsh", station: b.id } }, log)).error, /dsh/);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_3, undefined);
  assert.equal(readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`]?.cnv_3, undefined);
  // Omitted runtime uses the connect's default runtime on the target.
  const inv4 = await comma.request("task.invite", { task: "cnv_4", start: { requester: "u_ada", station: b.id } }, log);
  assert.ok(inv4.result?.session, JSON.stringify(inv4));
  assert.equal(readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_4.start.runtime, "claude");
  // Relay's own station named: runs locally on the relay without targetStation.
  const inv5 = await comma.request("task.invite", { task: "cnv_5", start: { requester: "u_ada", runtime: "claude", station: a.id } }, log);
  assert.equal(inv5.result?.session, `cm:TASK:${threadTsOf("cnv_5")}`, JSON.stringify(inv5));
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_5.targetStation, undefined);
  assert.equal((await comma.request("task.status", { task: "cnv_1" }, log)).result?.state, "idle");

  // Put: heard on the target, whose agent posts and ends its turn into the Task through the relay.
  const put = await comma.request("task.put", {
    task: "cnv_1", through: 2,
    messages: [
      { seq: 1, author: { kind: "agent", id: "router", name: "Router" }, text: "请看下登录页" },
      { seq: 2, author: { kind: "person", id: "u_ada", name: "Ada" }, text: "附件在这", files: [{ index: 0, name: "a.txt", size: 5 }] },
    ],
  }, log);
  assert.deepEqual(put.result, { through: 2 }, JSON.stringify(put));
  await given("the target's agent posted into the Task", () => comma.of("task.post").find((p) => p.text === "target-reply-1") ?? null, log);
  const post = comma.of("task.post").find((p) => p.text === "target-reply-1");
  assert.deepEqual([post.task, post.session], ["cnv_1", key]);
  const tdb = store(b.data);
  const targetSess = tdb.getSession(key);
  assert.ok(targetSess, "the session is the target's");
  assert.equal(store(a.data).getSession(key), null);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.fetched, 2);
  assert.equal(readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_1.fetched, 2);
  // Message author mapping on target preserves agent:router and person u_ada.
  const threadEntries = rows<{ author: string; text: string }>(
    b.data,
    "SELECT e.author, e.text FROM entries e JOIN threads t ON t.id=e.thread WHERE t.surface=? AND t.channel='TASK' AND t.thread_ts=? AND e.kind='message' ORDER BY e.n ASC LIMIT 2",
    `comma:cm@${a.id}`, ts,
  );
  assert.deepEqual(threadEntries.map((r) => [r.author, r.text]), [["agent:router", "请看下登录页"], ["u_ada", "附件在这"]]);

  // Inbound attachment download over real two-host mesh (comma.task_back -> task.file -> target uploads/).
  const fetched = await mcpCall(targetCur.door, targetSess!.token, "chat_history", { to: `TASK/${ts}`, fetch: ["cnv_1:2-0"] });
  assert.equal(fetched.status, 200, fetched.text);
  assert.notEqual(fetched.json?.result?.isError, true, fetched.text);
  const fetchText: string = fetched.json?.result?.content?.[0]?.text ?? "";
  assert.ok(fetchText.startsWith("Fetched files:\n"), `unexpected fetch reply: ${fetchText}`);
  const downloadedPath = fetchText.slice("Fetched files:\n".length).trim();
  assert.ok(existsSync(downloadedPath), `downloaded file missing at ${downloadedPath}`);
  assert.equal(readFileSync(downloadedPath, "utf8"), "hello");
  assert.deepEqual(
    comma.of("task.file").map((p) => [p.task, p.session, p.seq, p.index, p.offset]),
    [["cnv_1", key, 2, 0, 0], ["cnv_1", key, 2, 0, 3]],
  );

  // Turn 1's agent reply already declared all_done through the relay to Comma.
  await given("declared all_done sent to Comma", () => comma.of("task.post").some((p) => p.declared === "all_done") || null, log);

  // Outbound attachment post over real two-host mesh (target -> comma.task_back -> task.post -> task.posted_file).
  const shotPath = join(targetSess!.workspace, "shot.png");
  writeFileSync(shotPath, "png!!");
  const postedRes = await mcpCall(targetCur.door, targetSess!.token, "chat_post", {
    to: `TASK/${ts}`, text: "截图", files: [shotPath],
  });
  assert.equal(postedRes.status, 200, postedRes.text);
  assert.notEqual(postedRes.json?.result?.isError, true, postedRes.text);
  assert.deepEqual(postedFiles, [["shot.png", "png!!"]]);

  // The relay connects again: Comma hears how far it has the Task it runs elsewhere.
  comma.drop();
  await given("Comma heard again", () => (comma.of("task.hello").length > 1 && comma.of("task.hello").at(-1)) || null, log);
  assert.deepEqual(comma.of("task.hello").at(-1).tasks.find((t: Json) => t.task === "cnv_1"), { task: "cnv_1", fetched: 2 });

  // Target restarts (cold restart: end old warm runner since launch() binds a fresh MCP port):
  // relayed connect & surface are restored from comma-tasks.json before any new message arrives,
  // posting reaches Comma immediately, and turn 2 ends with kind=need_human -> declared=need_help.
  await targetCur.stop();
  const runnersDir = join(b.data, "run", "runners");
  if (existsSync(runnersDir)) {
    for (const f of readdirSync(runnersDir).filter((x) => x.endsWith(".json"))) {
      const info = readJson(join(runnersDir, f));
      if (typeof info?.pgid === "number") try { process.kill(-info.pgid, "SIGKILL"); } catch {}
      if (typeof info?.runner === "number") try { process.kill(info.runner, "SIGKILL"); } catch {}
    }
  }
  targetCur = await start(1);
  const afterRestart = await mcpCall(targetCur.door, targetSess!.token, "chat_post", {
    to: `TASK/${ts}`, text: "等你",
  });
  assert.equal(afterRestart.status, 200, afterRestart.text);
  assert.notEqual(afterRestart.json?.result?.isError, true, afterRestart.text);
  await given("post sent after target restart before any new task.put", () => comma.of("task.post").some((p) => p.text === "等你") || null, log);
  const put3 = await comma.request("task.put", {
    task: "cnv_1", through: 20,
    messages: [{ seq: 20, author: { kind: "person", id: "u_ada", name: "Ada" }, text: "再看看" }],
  }, log);
  assert.deepEqual(put3.result, { through: 20 }, JSON.stringify(put3));
  await given("declared need_help sent after target restart", () => comma.of("task.post").some((p) => p.declared === "need_help") || null, log);

  // Left: on the relay at once, and there; gone for Comma after.
  assert.deepEqual((await comma.request("task.leave", { task: "cnv_1" }, log)).result, {});
  await given("left on the target", () => readJson(`${b.data}/comma-tasks.json`)[`cm@${a.id}`].cnv_1.left === true || null, log);
  assert.equal(readJson(`${a.data}/comma-tasks.json`).cm.cnv_1.left, true);
  assert.equal((await comma.request("task.status", { task: "cnv_1" }, log)).result?.state, "gone");
  assert.deepEqual((await comma.request("task.put", { task: "cnv_1", messages: [] }, log)).result, { gone: true });
});
