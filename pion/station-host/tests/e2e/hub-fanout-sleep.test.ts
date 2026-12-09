// The host on a hub of the test's (mesh/hub-client.ts, hub-sleep.ts): station_list's describes and a search asked of
// every station at once (`fanout.ask`), a put answered (`state.put.ok`), and a serverless station let sleep only
// once the hub says so (`sleep.req`: refused, then let), stopping as at any stop and never dialing the hub again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { binary, children, closers, fresh, given, launch, runner, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

type Hub = { url: string; controls: Record<string, any>[]; dials: () => number; send: (f: object) => void; on: (f: (frame: Record<string, any>) => void) => void };

/// A cloud and a hub on one server: the presence socket given `state`, the hub's challenge and welcome to any hello.
async function hubOf(state: (url: string) => object): Promise<Hub> {
  const controls: Record<string, any>[] = [];
  const listeners: ((frame: Record<string, any>) => void)[] = [];
  let conn: WebSocket | null = null;
  let dials = 0;
  const server = createServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(404).end()); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/hub`;
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.startsWith("/v1/stations/connect")) {
        ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
        ws.send(JSON.stringify({ type: "state", ...state(url) }));
        return;
      }
      dials++;
      conn = ws;
      ws.on("message", (m, bin) => {
        if (bin) return;
        const f = JSON.parse(String(m));
        controls.push(f);
        if (f.type === "hello") ws.send(JSON.stringify({ type: "welcome", protocol: 1, hubId: "test", station: f.station, epoch: f.epoch, caps: [] }));
        else if (f.type === "ping") ws.send(JSON.stringify({ type: "pong", id: f.id }));
        else if (f.type === "state.put") ws.send(JSON.stringify({ type: "state.put.ok", id: f.id, seq: controls.length }));
        for (const l of listeners) l(f);
      });
      ws.send(JSON.stringify({ type: "challenge", nonce: `n-${dials}` }));
    });
  });
  closers.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  return { url, controls, dials: () => dials, send: (f) => conn?.send(JSON.stringify(f)), on: (f) => listeners.push(f) };
}

function mcp(port: number, token: string, name: string, args: object): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const j = JSON.parse(Buffer.concat(chunks).toString());
        resolve({ text: (j.result?.content ?? []).map((c: any) => c.text ?? "").join("\n"), error: j.result?.isError === true });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  });
}

const PEER = "a".repeat(64);

function chatOf(data: string, ws: string): string {
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('hub-chat','chat','hub-chat','Hub','lin','claude','cc',?,'hub-token',1,1,?)").run(data, ws);
  } finally { db.close(); }
  return "hub-token";
}

test("station_list and search ask every station through the hub at once; a sleeping one said so", { skip, timeout: 60_000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const station = stationDir({ language: "en" });
  const hub = await hubOf((url) => ({
    workspace: "w1", workspace_name: "Test", name: "test", grant_keys: grantKeys, revocations: [], relay_url: "", relay_urls: [],
    peers: [{ id: station.id, name: "test", ips: [] }, { id: PEER, name: "peer", ips: [] }], hub: { url, workspaces: ["w1"] },
  }));
  hub.on((f) => {
    if (f.type !== "fanout.ask") return;
    const asleep = hub.controls.filter((c) => c.type === "fanout.ask").length > 2;
    const answer = f.request?.method === "search.query"
      ? { ok: { groups: [{ kind: "chat", hits: [{ title: "found through the hub", key: "k" }] }] } }
      : asleep ? { error: "station is sleeping", code: "sleeping" } : { ok: { protocol: 1, version: "9.9.9", load: { cpu: 0.5 } } };
    hub.send({ type: "fanout.ask.ok", id: f.id, answers: { [PEER]: answer } });
  });
  mkdirSync(join(station.data, "mesh"), { recursive: true });
  writeFileSync(join(station.data, "mesh", "cloud.json"), JSON.stringify({
    origin: hub.url.replace("ws:", "http:").replace("/hub", ""), station: station.id, workspace: "w1", workspace_name: "Test", name: "test",
    grant_keys: grantKeys, revocations: [], relay_url: "", relay_urls: [], peers: [{ id: station.id, name: "test" }, { id: PEER, name: "peer" }],
  }));
  // (a token of its own in config: no cloud token asked for)
  writeFileSync(join(station.data, "config.json"), JSON.stringify({ language: "en", hub: { url: hub.url, token: "t" } }));
  const running = await launch(station.data, station.app, { PATH: process.env.PATH!, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const detail = () => `controls=${JSON.stringify(hub.controls.map((c) => c.type))} ${running.err()}`;
  await given("hub hello", () => hub.controls.find((f) => f.type === "hello"), detail);
  await given("a describe put answered", () => hub.controls.find((f) => f.type === "state.put"), detail);
  const token = chatOf(station.data, "w1");
  const listed = await mcp(running.door, token, "station_list", {});
  assert.equal(listed.error, false, listed.text);
  const peer = JSON.parse(listed.text).stations.find((s: any) => s.id === PEER);
  assert.equal(peer?.version, "9.9.9", listed.text);
  const fanout = hub.controls.find((f) => f.type === "fanout.ask");
  assert.deepEqual(fanout.request, { method: "describe", workspace: "w1" });
  assert.equal(fanout.workspace, "w1");
  assert.ok(!hub.controls.some((f) => f.type === "ask" && f.to === PEER && f.request?.method === "describe"), "no station asked alone: " + detail());
  const found = await mcp(running.door, token, "search", { query: "hub", kinds: ["chat"] });
  assert.match(found.text, /## peer\n/, found.text);
  assert.match(found.text, /found through the hub/, found.text);
  const again = await mcp(running.door, token, "station_list", {});
  const asleep = JSON.parse(again.text).stations.find((s: any) => s.id === PEER);
  assert.equal(asleep?.offline, "station is sleeping", again.text);
  await running.stop();
});

test("a standalone serverless station stays awake when refused and exits 42 once allowed to sleep", { skip, timeout: 60_000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const station = stationDir({ language: "en" });
  const hub = await hubOf(() => ({
    workspace: "w1", workspace_name: "Test", name: "test", grant_keys: grantKeys, revocations: [], relay_url: "", relay_urls: [],
    peers: [{ id: station.id, name: "test", ips: [] }],
  }));
  let asked = 0;
  hub.on((f) => {
    if (f.type !== "sleep.req") return;
    asked++;
    if (asked === 1) hub.send({ type: "sleep.rejected", id: f.id, reason: "inbox_advanced", latestInboxSeq: 1 });
    else hub.send({ type: "sleep.ok", id: f.id, sleepSeq: 7, epoch: f.epoch });
  });
  mkdirSync(join(station.data, "mesh"), { recursive: true });
  writeFileSync(join(station.data, "mesh", "cloud.json"), JSON.stringify({
    origin: hub.url.replace("ws:", "http:").replace("/hub", ""), station: station.id, workspace: "w1", workspace_name: "Test", name: "test",
    grant_keys: grantKeys, revocations: [], relay_url: "", relay_urls: [], peers: [{ id: station.id, name: "test" }],
  }));
  writeFileSync(join(station.data, "config.json"), JSON.stringify({ language: "en", hub: { url: hub.url, token: "t", mode: "serverless" } }));
  const wakeFile = join(station.data, "test-wake-handle");
  writeFileSync(wakeFile, "v1.test.1.signature\n", { mode: 0o400 });
  const child = spawn(binary!, ["run", "--app", station.app, "--data", station.data], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH!, HOME: fresh("home"), STILLFAIL_RUNNER: runner,
      STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_TEST_HUB_IDLE_MS: "200", STILLFAIL_HUB_WAKE_HANDLE_FILE: wakeFile,
    },
  });
  children.push(child);
  let output = "";
  child.stdout!.on("data", (data) => { output += data; });
  child.stderr!.on("data", (data) => { output += data; });
  const detail = () => `controls=${JSON.stringify(hub.controls.map((c) => c.type))} ${output.slice(-3000)}`;
  const hello = await given("hub hello", () => hub.controls.find((f) => f.type === "hello"), detail);
  assert.equal(hello.mode, "serverless");
  assert.deepEqual(hello.wake, { handle: "v1.test.1.signature" });
  const first = await given("first sleep.req", () => hub.controls.find((f) => f.type === "sleep.req"), detail);
  assert.equal(first.epoch, hello.epoch);
  assert.equal(first.reason, "idle");
  await given("asked again after being kept awake", () => hub.controls.filter((f) => f.type === "sleep.req").length >= 2, detail);
  await given("the station stopped once let sleep", () => child.exitCode !== null || child.signalCode !== null, detail);
  assert.equal(child.exitCode, 42, detail());
  assert.equal(hub.dials(), 1, "never dialed the hub again: " + detail());
});
