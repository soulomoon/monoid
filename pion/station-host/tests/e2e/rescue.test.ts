// station_rescue between two hosts of one workspace (rescue/client.ts, trust.ts, jobs/remote.ts `stationRescue`):
// B's machine runs the real `stillfail-rescue` beside its station; B's host binds that rescue's id with its own key in
// `describe` and writes the trust snapshot the rescue admits A by; A learns the binding from station_list, verified
// by B's signature (as Node's `verifyRescueBinding` checks it), and an agent on A calls B's rescue over
// `stillfail/rescue/1` on a connection of its own: `ping`, a refusal while B's station still answers, and a forced
// `exec` with its reason. Under scripts/native.ts run (mesh runner), with the rescue's binary (STILLFAIL_RESCUE_BIN).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WebSocket } from "ws";
import { verifyRescueBinding } from "../../../../station/src/rescue/trust.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";
import { children, closers, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();
const rescueBin = process.env.STILLFAIL_RESCUE_BIN ?? "";

async function plane(stateOf: (station: string) => object) {
  const sockets = new Map<WebSocket, string>();
  const server = httpServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}")); });
  const wss = new WebSocketServer({ noServer: true });
  const send = (ws: WebSocket, station: string) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(station) })); };
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      send(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { for (const s of sockets.keys()) s.terminate(); wss.close(); server.closeAllConnections(); server.close(); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, push: () => { for (const [ws, st] of sockets) send(ws, st); } };
}

function tool(port: number, token: string, name: string, args: object): Promise<{ text: string; error: boolean }> {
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

test("an agent calls another station's rescue through the binding its station signed", { skip: skip || (rescueBin === "" || !existsSync(rescueBin) ? "no stillfail-rescue (STILLFAIL_RESCUE_BIN)" : false), timeout: 90_000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
  }
  // B's rescue, its own key and its direct addresses as it writes them, beside B's station.
  const rescue = spawn(rescueBin, ["run", "--data", b.data], { stdio: "ignore", env: { ...process.env, HOME: b.data } });
  children.push(rescue);
  const rescueId = await given("B's rescue id", () => (existsSync(join(b.data, "rescue", "node_id")) ? readFileSync(join(b.data, "rescue", "node_id"), "utf8").trim() : null), () => "");
  await given("B's rescue addresses", () => existsSync(join(b.data, "rescue", "direct_addrs.json")), () => "");
  const env = { PATH: process.env.PATH!, STILLFAIL_MESH_BIND_ADDR: "0.0.0.0:0" };
  const [sa, sb] = [await launch(a.data, a.app, env), await launch(b.data, b.app, env)];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  try {
    // (bound on every address, so the rescue's private ones are reached: the port said beside 0.0.0.0)
    const portOf = (err: () => string) => () => { const m = /mesh listening\b[^\n]*?sockets=[^\n]*?"0\.0\.0\.0:(\d+)"/.exec(err()); return m ? Number(m[1]) : null; };
    const [pa, pb] = [await given("A's mesh", portOf(sa.err), detail), await given("B's mesh", portOf(sb.err), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) await given("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    // B's trust snapshot admits A in the workspace, as the rescue reads it.
    const trust = await given("B's trust snapshot", () => {
      const t = readJson(join(b.data, "rescue", "trust.json"));
      return t?.workspaces?.[0]?.allowedPeers?.includes(a.id) ? t : null;
    }, detail);
    assert.deepEqual([trust.v, trust.stationId, trust.workspaces[0].id, trust.workspaces[0].rig], [1, b.id, "w1", false]);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('rescue-chat','chat','rescue-chat','Rescue','lin','claude','cc',?,'rescue-token',1,1,'w1')").run(a.data);
    } finally { db.close(); }
    // Before A heard B describe itself there is no binding to go by.
    const early = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "ping" });
    assert.equal(early.error, true, early.text);
    assert.match(early.text, /no verified rescueId cached for b/);
    const listed = await tool(sa.door, "rescue-token", "station_list", {});
    const row = JSON.parse(listed.text).stations.find((s: any) => s.id === b.id);
    assert.equal(row?.rescueId, rescueId, listed.text);
    assert.ok(verifyRescueBinding(b.id, row.rescueId, row.rescueBindSig), "B's binding is B's own signature");
    await given("A keeps B's verified binding", () => readJson(join(a.data, "rescue", "peers.json"))?.peers?.some((x: any) => x.stationId === b.id && x.rescueId === rescueId), detail);
    const ping = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "ping" });
    assert.equal(ping.error, false, ping.text + "\n" + detail());
    const pinged = JSON.parse(ping.text);
    assert.deepEqual([pinged.stationId, pinged.rescueId, pinged.action], [b.id, rescueId, "ping"]);
    assert.equal(typeof pinged.result?.os, "string", ping.text);
    // A command while B's station still answers: refused; forced with a reason, run by the rescue.
    const refused = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "exec", command: "echo rescued" });
    assert.equal(refused.error, true, refused.text);
    assert.match(refused.text, /primary station b is reachable/);
    const forced = await tool(sa.door, "rescue-token", "station_rescue", { station: "b", action: "exec", command: "echo rescued", force: true, reason: "e2e" });
    assert.equal(forced.error, false, forced.text + "\n" + detail());
    const ran = JSON.parse(forced.text);
    assert.deepEqual([ran.force, ran.reason], [true, "e2e"]);
    assert.match(JSON.stringify(ran.result), /rescued/);
    // This station itself is refused.
    const self = await tool(sa.door, "rescue-token", "station_rescue", { station: "a", action: "ping" });
    assert.deepEqual([self.error, self.text], [true, "station_rescue cannot target this station itself"]);
  } finally {
    await sa.stop();
    await sb.stop();
    rescue.kill("SIGTERM");
  }
});
