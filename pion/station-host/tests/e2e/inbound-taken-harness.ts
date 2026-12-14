// What inbound-taken-routed.test.ts and inbound-taken-engines.test.ts share: a station of w1 the test plays on loopback
// iroh (blackbox-http-vault-elsewhere-peers.test.ts), its `connect.event` answers held or chosen, and a Feishu
// stand-in (STILLFAIL_FEISHU_API) whose socket keeps the station's answers to events by their seq.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import wsPkg from "../../../../station/node_modules/ws/index.js";
import { DATA as FEISHU_DATA, decode as decodeFeishuFrame, encode as encodeFeishuFrame } from "../../../../station/src/feishu/frame.ts";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { Cloud } from "../../../../station/src/cloud/state.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, servePeer } from "../../../../station/src/mesh/peer.ts";
const { WebSocketServer } = wsPkg;

/// A station of w1 the test plays: what it is handed (`connect.event`), as it arrives and once let go; with `hold`, each
/// answer waits until the test lets it go; `answer` says what it answers (it may throw: a refusal).
export type Played = {
  id: string;
  addr: string;
  peers: { id: string; name: string; ips: string[] }[];
  arrived: string[];
  handed: string[];
  gates: (() => void)[];
  hold: boolean;
  answer: (req: any) => unknown;
};

export async function played(closers: (() => void)[], name: string, turns: number): Promise<Played> {
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [PEER_BYTES_ALPN, PEER_ALPN], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const p: Played = { id: ep.id(), addr: ep.sockets().find((x: string) => x.startsWith("127.0.0.1:"))!, peers: [], arrived: [], handed: [], gates: [], hold: false, answer: () => ({ delivered: true }) };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "w1", workspace_name: "团队", name, station: ep.id(), peers: p.peers, revocations: [], joined: [] },
    lock: null, peersCurrent: true, relays: () => [],
  });
  const conns: Connection[] = [];
  void (async () => {
    for (;;) {
      const conn = await ep.accept();
      if (!conn) return;
      conns.push(conn);
      void servePeer(conn, cloud, { handle: async (_ws: string, _peer: string, req: any) => {
        if (req.method === "describe") {
          return { protocol: 1, version: "0.1.99", tasks: false, peerPool: true, mode: "full", sessions: true, acceptAutoChats: true, load: { running: { turns }, cpus: 8, loadAvg: [0.1], memory: { totalBytes: 1000, availableBytes: 500 } } };
        }
        if (req.method === "connect.bots") return {};
        if (req.method !== "connect.event") throw new Error(`unknown method ${req.method}`);
        const said = JSON.stringify(req);
        p.arrived.push(said);
        if (p.hold) await new Promise<void>((r) => p.gates.push(r));
        p.handed.push(said);
        return p.answer(req);
      } } as any).catch(() => {});
    }
  })();
  closers.push(() => { for (const g of p.gates.splice(0)) g(); for (const c of conns) c.close(0, ""); void ep.close(); });
  return p;
}

export const of = (said: string[], id: string) => said.filter((r) => r.includes(id)).length;

/// Feishu: its API (each request kept, a path's answer as `said` gives it, a path in `held` answered once let go) and
/// its socket (the station's answers to events kept by their seq).
export async function feishu(closers: (() => void)[]) {
  const said: Record<string, () => unknown> = {};
  const held: Record<string, (() => void)[] | undefined> = {};
  const asked: { method: string; path: string }[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    req.on("data", () => {});
    req.on("end", async () => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      asked.push({ method: req.method ?? "GET", path });
      const gate = held[path];
      if (gate) await new Promise<void>((r) => gate.push(r));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(said[path]?.() ?? { code: 0, data: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => { for (const g of Object.values(held)) for (const r of g?.splice(0) ?? []) r(); server.closeAllConnections(); server.close(); });
  const sockets: any[] = [];
  const answered = new Set<string>();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", r));
  closers.push(() => { for (const ws of sockets) ws.close(); wss.close(); });
  wss.on("connection", (ws: any) => {
    sockets.push(ws);
    ws.on("message", (m: Buffer) => {
      const f = decodeFeishuFrame(new Uint8Array(m));
      if (f.method === FEISHU_DATA && Buffer.from(f.payload ?? []).toString("utf8").includes("200")) answered.add(String(f.seqId));
    });
  });
  said["/open-apis/auth/v3/tenant_access_token/internal"] = () => ({ code: 0, tenant_access_token: "t-fei", expire: 7200 });
  said["/open-apis/bot/v3/info"] = () => ({ code: 0, bot: { app_name: "Fei Bot", open_id: "ou_bot" } });
  said["/open-apis/tenant/v2/tenant/query"] = () => ({ code: 0, data: { tenant: { name: "Acme", tenant_key: "tk1" } } });
  said["/callback/ws/endpoint"] = () => ({ code: 0, data: { URL: `ws://127.0.0.1:${(wss.address() as { port: number }).port}/feishu`, ClientConfig: { PingInterval: 120 } } });
  said["/open-apis/im/v1/chats/oc_g"] = () => ({ code: 0, data: { chat_mode: "group", group_message_type: "chat" } });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // A message of the group `oc_g` addressed to the bot (its conversation `om_root`), quoting `parent` where given.
  const send = (seq: bigint, id: string, parent?: string) => {
    const message: Record<string, unknown> = {
      message_type: "text", chat_id: "oc_g", message_id: id, root_id: "om_root", chat_type: "group",
      content: JSON.stringify({ text: `@_user_1 said as ${id}` }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Fei Bot" }],
    };
    if (parent) message.parent_id = parent;
    const payload = Buffer.from(JSON.stringify({ header: { event_type: "im.message.receive_v1", tenant_key: "tk1" }, event: { sender: { sender_type: "user", sender_id: { open_id: "ou_human" } }, message } }));
    sockets.at(-1).send(encodeFeishuFrame({ seqId: seq, logId: seq, service: 1, method: FEISHU_DATA, headers: [["type", "event"]], payload }));
  };
  // What the station posted in Feishu (a notice in a thread).
  const posts = () => asked.filter((x) => x.method === "POST" && x.path.startsWith("/open-apis/im/v1/messages")).length;
  return { said, held, asked, sockets, answered, origin, send, posts };
}
