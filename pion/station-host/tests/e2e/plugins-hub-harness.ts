// The plugin suites' control plane and hub of the test's (plugins-hub-sync.test.ts, plugins-install-sched.test.ts):
// the presence socket gives each station its state (`stateOf`, with the hub on for its workspace) and the hub
// welcomes each station and carries its asks to the other, as the real one does, noting each method it carried.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { WebSocket } from "ws";
import { closers } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

export async function hubPlane(ws: string, stateOf: (id: string, hubUrl: string) => object) {
  const presence = new Map<string, WebSocket>();
  const hubs = new Map<string, WebSocket>();
  const viaHub: string[] = [];
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const authority = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const hubUrl = `ws://${authority}/hub`;
  const state = (id: string) => ({ type: "state", ...stateOf(id, hubUrl) });
  server.on("request", (req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/stations/hub/token") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          hub_url: hubUrl, token: "test-hub-token", expires_at: Math.floor(Date.now() / 1000) + 1200, workspaces: [ws],
        }));
      } else res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const relayed = new Map<string, { from: WebSocket; id: string }>();
  let next = 0;
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (sock) => {
      if (req.url?.startsWith("/v1/stations/connect")) {
        const id = String(req.headers["x-stillfail-station"] ?? "");
        presence.set(id, sock);
        sock.on("message", (m) => { if (String(m) === "ping") sock.send("pong"); });
        sock.send(JSON.stringify(state(id)));
        return;
      }
      let station = "";
      sock.on("message", (m, bin) => {
        if (bin) return;
        const f = JSON.parse(String(m));
        if (f.type === "hello") {
          station = f.station;
          hubs.set(station, sock);
          sock.send(JSON.stringify({ type: "welcome", protocol: 1, hubId: "test", station, epoch: f.epoch, caps: ["streams-v1"] }));
        } else if (f.type === "ping") sock.send(JSON.stringify({ type: "pong", id: f.id }));
        else if (f.type === "ask") {
          viaHub.push(String(f.request?.method ?? ""));
          const to = hubs.get(f.to);
          if (!to) return void sock.send(JSON.stringify({ type: "ask.err", id: f.id, code: "offline", error: "not connected" }));
          const fid = `r${next++}`;
          relayed.set(fid, { from: sock, id: f.id });
          to.send(JSON.stringify({ type: "ask.in", id: fid, workspace: f.workspace, from: station, request: f.request }));
        } else if (f.type === "reply") {
          const back = relayed.get(f.id);
          if (!back) return;
          relayed.delete(f.id);
          back.from.send(JSON.stringify(f.error === undefined
            ? { type: "ask.ok", id: back.id, result: f.result }
            : { type: "ask.err", id: back.id, code: f.refused ? "refused" : "failed", error: f.error }));
        }
      });
      sock.send(JSON.stringify({ type: "challenge", nonce: `n-${Math.random()}` }));
    });
  });
  closers.push(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  /// The cloud.json a station starts with, as its state says.
  const cloud = (id: string) => {
    const { type: _, ...rest } = state(id);
    return JSON.stringify({ origin: `http://${authority}`, station: id, ...rest });
  };
  const push = (...ids: string[]) => { for (const id of ids) presence.get(id)?.send(JSON.stringify(state(id))); };
  return { hubs, viaHub, cloud, push };
}
