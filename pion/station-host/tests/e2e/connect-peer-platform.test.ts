// Real-host over-mesh (`stillfail/station/2`) E2E regression tests for Slack/Feishu/Group `connect.call`
// parity, 1 GiB cap, upload-before-post, history, `connect.bots`, `connect.moved`, and session/skill peer RPCs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { loadAddon, type Endpoint } from "../../../../station/src/mesh/endpoint.ts";
import { RemoteSurface } from "../../../../station/src/connects/remote.ts";
import { SlackSurface } from "../../../../station/src/slack/surface.ts";
import { loginBlocks } from "../../../../station/src/slack/cards.ts";
import { FeishuClient } from "../../../../station/src/feishu/web.ts";
import { FeishuSurface } from "../../../../station/src/feishu/surface.ts";
import { questionCard } from "../../../../station/src/feishu/cards.ts";
import { LineReader, writeLine } from "./member-door.ts";
import { closers, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
const PEER_ALPN = Buffer.from("stillfail/station/2");
const NOTICE_MARK = "\u2063";
const CHIP_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY3sAAAAASUVORK5CYII=", "base64");

async function ask(ep: Endpoint, station: string, addr: string, workspace: string, req: object, bytes?: Buffer): Promise<{ result?: any; error?: string; body?: Buffer }> {
  const conn = await ep.connect({ id: station, relays: [], ips: [addr] }, PEER_ALPN);
  try {
    const stream = await conn.openBi();
    await writeLine(stream, bytes === undefined ? { workspace, request: req } : { workspace, request: req, bytes: true });
    if (bytes !== undefined) await stream.write(bytes).catch(() => undefined);
    await stream.finish().catch(() => undefined);
    const reader = new LineReader(stream);
    const head = await reader.line();
    if (head?.bytes === true) {
      const parts: Buffer[] = [];
      for (let c = await reader.chunk(); c !== null; c = await reader.chunk()) parts.push(c);
      head.body = Buffer.concat(parts);
    }
    return head;
  } finally {
    conn.close(0, "");
  }
}

async function mockPlatforms() {
  const calls: { path: string; form: URLSearchParams; body: string }[] = [];
  let seq = 1;
  let releaseBarrier: (() => void) | null = null;
  let enteredBarrier: (() => void) | null = null;
  const barrier = new Promise<void>((r) => (enteredBarrier = r));
  let cardkitBarrier: Promise<void> | null = null;
  let releaseCardkit: (() => void) | null = null;
  let cardkitEntered: (() => void) | null = null;
  let holdUsersInfo = true;
  let failNextSlackUpload = false;
  let failNextFeishuFileReply: false | 503 | 230001 = false;
  let flatSeq = 0;
  let uploadedBytes = 0;

  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    req.on("end", async () => {
      const buf = Buffer.concat(chunks);
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = u.pathname;
      const body = buf.toString("utf8");
      const form = new URLSearchParams(body);
      calls.push({ path, form, body });
      if (path.endsWith("/resources/chip")) {
        return res.writeHead(200, { "content-type": "image/png", "content-disposition": "attachment; filename=chip.png" }).end(CHIP_PNG);
      }
      if (path.endsWith("/resources/gone")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 230001, msg: "fixture resource unavailable" }));
      }
      if (path === "/open-apis/im/v1/images") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { image_key: "img_chip" } }));
      }
      if (path.endsWith("/om_attachment/reply")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: "om_file_receipt" } }));
      }
      if (path.endsWith("/contact/v3/users/ou_fixture")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { user: { name: "Fixture Person", email: "fixture@example.com" } } }));
      }
      if (path.endsWith("/contact/v3/users/ou_absent")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 232001, msg: "user not found" }));
      }
      if (path === "/open-apis/im/v1/messages" && u.searchParams.get("container_id") === "omt_link") {
        const content = JSON.stringify({ title: "", content: [[{ tag: "a", text: "Open proposal", href: "https://example.com/#proposal=r6" }, { tag: "text", text: " " + NOTICE_MARK }]] });
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { has_more: false, items: [{ message_id: "om_link", chat_id: "oc_room", thread_id: "omt_link", msg_type: "post", sender: { id: "cli_fixture", sender_type: "app" }, body: { content } }] } }));
      }
      if (path === "/open-apis/im/v1/messages" && u.searchParams.get("container_id") === "omt_photo") {
        const base = { chat_id: "oc_fixture", thread_id: "omt_photo", sender: { sender_type: "user", id: "ou_fixture" } };
        const items = [
          { ...base, msg_type: "post", message_id: "om_words", body: { content: JSON.stringify({ title: "", content: [[{ tag: "text", text: "hello" }]] }) } },
          { ...base, msg_type: "image", message_id: "om_img", body: { content: JSON.stringify({ image_key: "chip" }) } },
        ];
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { has_more: false, items } }));
      }
      if (path === "/open-apis/im/v1/messages" && u.searchParams.get("container_id") === "omt_inline") {
        const content = JSON.stringify({ title: "", content: [[{ tag: "text", text: "Diagram" }, { tag: "img", image_key: "img_review" }]] });
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { has_more: false, items: [{ message_id: "om_inline", chat_id: "oc_fixture", thread_id: "omt_inline", msg_type: "post", sender: { id: "ou_fixture", sender_type: "user" }, body: { content } }] } }));
      }
      if (path === "/api/files.info") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, file: { id: "FREVIEW", name: "review.txt", size: 12, url_private_download: "https://files.slack.com/freview" } }));
      }
      if (path === "/api/users.info") {
        const reply = () =>
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, user: { id: "U1", name: "lin", profile: { display_name: "Lin", email: "lin@example.com" } } }));
        if (holdUsersInfo) {
          holdUsersInfo = false;
          releaseBarrier = reply;
          enteredBarrier?.();
          return;
        }
        return reply();
      }
      if (path === "/api/conversations.info") {
        const ch = form.get("channel") ?? u.searchParams.get("channel") ?? "C1";
        if (ch === "CEXT") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, channel: { id: "CEXT", name: "shared", is_ext_shared: true } }));
        if (ch === "CFAIL") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "channel_not_found" }));
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, channel: { id: ch, name: "general" } }));
      }
      if (path === "/api/conversations.replies") {
        if (form.get("channel") === "CHISTORY") {
          const page = Number(form.get("cursor") || "0");
          const msgs = Array.from({ length: 200 }, (_, i) => {
            const idx = page * 200 + i;
            const last = page === 20 && i === 199;
            return {
              ts: String(1700000000 + idx),
              user: last ? "UBOT" : "U1",
              text: last ? "latest bot post" : `m-${idx}`,
              ...(last ? { files: [{ id: "F21", name: "review.txt", size: 42, url_private_download: "https://files.slack.com/f21" }] } : {}),
            };
          });
          return res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ ok: true, messages: msgs, response_metadata: { next_cursor: page < 20 ? String(page + 1) : "" } }),
          );
        }
        if (form.get("channel") === "CNOTICE") {
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, messages: [{ ts: "1700.55", user: "UBOT", text: `Proposal [#p-42]${NOTICE_MARK}` }] }));
        }
        if (form.get("channel") === "CTABLE") {
          return res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ ok: true, messages: [{ ts: "1701", user: "U1", text: "Summary", blocks: [{ type: "table", rows: [[{ type: "raw_text", text: "Count" }], [{ type: "raw_number", number: 5 }]] }] }] }),
          );
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ok: true, messages: [{ ts: "1700.1", user: "U1", text: "m1" }, { ts: "1700.2", user: "U1", text: "m2" }, { ts: "1700.3", user: "U1", text: "m3" }] }),
        );
      }
      if (path === "/api/users.lookupByEmail") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, user: { id: "U1", deleted: false } }));
      }
      if (path === "/api/users.conversations") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, channels: [{ id: "C1", name: "general", is_private: false }] }));
      }
      if (path === "/api/conversations.members") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, members: ["U1", "UBOT"] }));
      }
      if (path === "/api/users.list") {
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ ok: true, members: [{ id: "U1", profile: { display_name: "Lin", real_name: "Lin Chen" } }, { id: "UBOT", is_bot: true, profile: { display_name: "Bot" } }] }),
        );
      }
      if (path === "/api/files.getUploadURLExternal") {
        if (failNextSlackUpload) {
          failNextSlackUpload = false;
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "temporarily_unavailable" }));
        }
        const port = (server.address() as { port: number }).port;
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, upload_url: `http://127.0.0.1:${port}/upload-target`, file_id: "F_EXT_1" }));
      }
      if (path === "/upload-target") {
        uploadedBytes += buf.length;
        return res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      }
      if (path === "/api/files.completeUploadExternal") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, files: [{ id: "F_EXT_1" }] }));
      }
      if ((path === "/api/agents.sessions.setStatus" || path === "/api/assistant.threads.setStatus") && form.get("channel_id") === "CMISS") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "missing_scope" }));
      }
      if (path === "/api/chat.update") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, ts: form.get("ts") ?? "1700.1" }));
      }
      if (path === "/open-apis/auth/v3/tenant_access_token/internal") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, tenant_access_token: "fixture" }));
      }
      if (path === "/open-apis/bot/v3/info") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, bot: { open_id: "ou_bot_fixture" } }));
      }
      if (path === "/callback/ws/endpoint") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { URL: `ws://127.0.0.1:${port}/feishu-ws` } }));
      }
      if (path === "/open-apis/contact/v3/users/batch_get_id") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { user_list: [{ email: "lin@example.com", user_id: "ou_lin" }] } }));
      }
      if (path === "/open-apis/im/v1/files") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { file_key: "file_k1" } }));
      }
      if (path === "/open-apis/im/v1/messages/om_chosen/reply") {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.msg_type === "file") {
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 230001, msg: "file rejected" }));
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: "om_text" } }));
      }
      if (path === "/open-apis/im/v1/chats" && req.method === "GET") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { has_more: false, items: [{ chat_id: "oc_fixture", name: "Fixture room" }] } }));
      }
      if (path === "/open-apis/im/v1/chats/oc_fixture" && req.method === "GET") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { chat_mode: "group", name: "Fixture room" } }));
      }
      if (path === "/open-apis/im/v1/chats/oc_fixture/members" && req.method === "GET") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { has_more: false, items: [{ member_id: "ou_lin", name: "Lin" }] } }));
      }
      if (path === "/open-apis/cardkit/v1/cards" && req.method === "POST") {
        if (cardkitBarrier) {
          const hold = cardkitBarrier;
          cardkitBarrier = null;
          cardkitEntered?.();
          cardkitEntered = null;
          await hold;
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { card_id: "card_work_1" } }));
      }
      if (path.startsWith("/open-apis/cardkit/v1/cards/") && req.method === "PUT") {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: {} }));
      }
      if (path.startsWith("/open-apis/im/v1/messages/") && (req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE")) {
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: "om_edited" } }));
      }
      if (path === "/open-apis/im/v1/messages/om_reply/reply") {
        if (failNextFeishuFileReply === 503) {
          failNextFeishuFileReply = false;
          return res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ code: 503, msg: "unavailable" }));
        }
        if (failNextFeishuFileReply === 230001) {
          failNextFeishuFileReply = false;
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 230001, msg: "rate limited" }));
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: "om_file_1" } }));
      }
      if (path === "/open-apis/im/v1/messages/om_file/resources/file_k" && req.method === "GET") {
        return res.writeHead(200, { "content-type": "application/octet-stream" }).end("fixture-bytes");
      }
      if (path === "/open-apis/im/v1/messages" && req.method === "GET") {
        if (u.searchParams.get("container_id") === "omt_r5") {
          return res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ code: 0, data: { has_more: false, items: [{ message_id: "om_notice", msg_type: "post", sender: { id: "cli_fixture", sender_type: "app" }, body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: `Proposal [#r5]${NOTICE_MARK}` }]] } }) } }] } }),
          );
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ code: 0, data: { has_more: false, items: [{ message_id: "om_1", sender: { id: "ou_1", sender_type: "user" }, body: { content: JSON.stringify({ text: "f1" }) } }, { message_id: "om_2", sender: { id: "ou_1", sender_type: "user" }, body: { content: JSON.stringify({ text: "f2" }) } }] } }),
        );
      }
      if (path === "/open-apis/im/v1/messages") {
        const targetType = u.searchParams.get("receive_id_type");
        const parsed = body ? JSON.parse(body) : {};
        if (targetType === "open_id" && parsed.receive_id === "ou_flat") {
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: `om_flat${++flatSeq}`, chat_id: "oc_flat" } }));
        }
        if (targetType === "chat_id" && parsed.receive_id === "oc_flat") {
          return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data: { message_id: `om_chat_${++flatSeq}`, chat_id: "oc_flat" } }));
        }
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify(targetType === "open_id" ? { code: 0, data: { message_id: "om_reply", chat_id: "oc_fixture" } } : { code: 230001, msg: "invalid receive_id" }),
        );
      }
      let payload: any = { ok: true };
      if (path === "/api/auth.test") payload = { ok: true, team: "Acme", team_id: "T1", user_id: "UBOT", bot_id: "B1" };
      else if (path === "/api/apps.connections.open") payload = { ok: true, url: "ws://127.0.0.1:1/never" };
      else if (path === "/api/chat.postMessage") payload = { ok: true, channel: form.get("channel") ?? "C1", ts: `1700000000.000${seq++}` };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
    });
  });
  const wss = new WebSocketServer({ server, path: "/feishu-ws" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    async waitFeishuWorkersReady(expected: number): Promise<void> {
      const signal = AbortSignal.timeout(10_000);
      while (wss.clients.size < expected) await once(wss, "connection", { signal });
    },
    barrier,
    release: () => releaseBarrier?.(),
    uploadedBytes: () => uploadedBytes,
    failNextSlackUpload: () => (failNextSlackUpload = true),
    failNextFeishuFileReply: (mode: 503 | 230001 = 503) => (failNextFeishuFileReply = mode),
    holdNextCardkit: () => {
      let entered!: () => void;
      const onEntered = new Promise<void>((r) => { entered = r; });
      cardkitEntered = entered;
      cardkitBarrier = new Promise<void>((r) => { releaseCardkit = r; });
      return { onEntered, release: () => releaseCardkit?.() };
    },
  };
}

test("final 7 peer RPCs + connect.moved: Slack/Feishu contracts, 1 GiB cap, upload-before-post, history, and bot cap", { skip, timeout: 120_000 }, async () => {
  const plat = await mockPlatforms();
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-test" }, models: ["claude-opus-5-5"] }];
  const connects = [
    { id: "sl-home", kind: "slack", enabled: true, workspace: "w1", slack: { botToken: "xoxb-test", appToken: "xapp-test" }, bind: { runtime: "claude", profile: "cc" } },
    { id: "fs-home", kind: "feishu", enabled: true, workspace: "w1", feishu: { appId: "cli_fixture", appSecret: "fixture", directThreads: true }, bind: { runtime: "claude", profile: "cc" } },
    { id: "fs-flat", kind: "feishu", enabled: true, workspace: "w1", feishu: { appId: "cli_fixture", appSecret: "fixture", directThreads: false }, bind: { runtime: "claude", profile: "cc" } },
    { id: "grp", kind: "group", enabled: true, workspace: "w1", group: {}, bind: { runtime: "claude", profile: "cc" } },
    { id: "sl-off", kind: "slack", enabled: false, workspace: "w1", slack: { botToken: "xoxb-off" }, bind: { runtime: "claude", profile: "cc" } },
  ];
  const host = stationDir({ language: "en", profiles, connects, maxNudges: 0 });
  mkdirSync(join(host.data, "agent", "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(host.data, "agent", "skills", "demo-skill", "SKILL.md"), "# Demo Skill\nBody\n", { mode: 0o644 });
  writeFileSync(join(host.data, "agent", "skills", "demo-skill", "notes.md"), "# Notes\nDetails\n", { mode: 0o644 });

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const peerEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const outsiderEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  closers.push(() => {
    void peerEp.close();
    void outsiderEp.close();
  });

  const peerId = peerEp.id();
  const placeOf = (st: string) => ({
    workspace: "w1",
    workspace_name: "Home",
    name: st === host.id ? "host" : "peer",
    peers: [{ id: host.id, name: "host", ips: [] }, { id: peerId, name: "peer", ips: [] }],
    revocations: [],
    workspaces: [{ workspace: "w2", workspace_name: "Other", name: "host", peers: [{ id: host.id, name: "host", ips: [] }], revocations: [] }],
  });
  const cp = await plane(placeOf);
  mkdirSync(join(host.data, "mesh"), { recursive: true });
  const { workspaces, ...home } = placeOf(host.id);
  writeFileSync(join(host.data, "mesh", "cloud.json"), JSON.stringify({ origin: cp.origin, station: host.id, relay_url: "", relay_urls: [], revocations: [], ...home, joined: workspaces }));

  const launched = await launch(host.data, host.app, {
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_SLACK_API: `${plat.origin}/api`,
    STILLFAIL_FEISHU_API: plat.origin,
  });
  const addr = `127.0.0.1:${await given("mesh listening", () => launched.meshPort(), () => launched.err().slice(-1500))}`;
  // Wait for sessions actor peer dispatcher registration (eliminates startup race under parallel shard load).
  await given("session dispatcher serves reads", async () => {
    const r = await ask(peerEp, host.id, addr, "w1", { method: "session.list", session: "parent-1", args: { limit: 1 } });
    return !r.error;
  }, () => "session.list not ready");
  const connectRef = { id: "sl-home", origin: host.id };

  // P2-7: connect.call runs on dedicated 8-worker connect_pool, never blocking session.list on WaitPool.
  const pending = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "api", args: ["users.info", { user: "U1" }] });
  await plat.barrier;
  try {
    const independent = await ask(peerEp, host.id, addr, "w1", { method: "session.list", session: "parent-1", args: { limit: 1 } });
    assert.equal(independent.result?.filtered, true, JSON.stringify(independent));
  } finally {
    plat.release();
  }
  assert.equal((await pending).result?.result?.answer?.ok, true);

  // Feishu email resolution -> open_id, attachment HTTP 503 error propagation & Feishu history.
  const fsUp = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "upload", args: [{ name: "a.txt" }] }, Buffer.from("abc"));
  plat.failNextFeishuFileReply();
  const fsFail = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "begin", args: ["lin@example.com", "hello", "", [{ path: fsUp.result.result.path, name: "a.txt" }], null] });
  assert.match(String(fsFail.error ?? ""), /503/);
  assert.ok(plat.calls.some((c) => c.path === "/open-apis/contact/v3/users/batch_get_id"));
  assert.equal(JSON.parse(plat.calls.filter((c) => c.path === "/open-apis/im/v1/messages").at(-1)!.body).receive_id, "ou_lin");

  const fsHist = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "history", args: [{ channel: "oc_fixture", threadTs: "omt_1" }, "om_2", 1] });
  assert.deepEqual(fsHist.result?.result?.map((m: any) => m.ts), ["om_1"]);

  // 20 MiB streaming upload succeeds; >1 GiB upload rejected with "file limit exceeded".
  const bigBuf = Buffer.alloc(20 * 1024 * 1024, 0x41);
  const bigUp = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "upload", args: [{ name: "sample.bin", size: bigBuf.length }] }, bigBuf);
  assert.ok(String(bigUp.result?.result?.path ?? "").endsWith("/sample.bin"));
  const tooBig = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "upload", args: [{ name: "huge.bin", size: 1073741825 }] }, Buffer.from("x"));
  assert.equal(tooBig.error, "file limit exceeded");

  // Slack upload failure occurs BEFORE chat.postMessage (0 duplicate text posts).
  const failUp = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "upload", args: [{ name: "fail.txt" }] }, Buffer.from("fail"));
  const beforeFailPost = plat.calls.length;
  plat.failNextSlackUpload();
  const failedPost = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "post", args: [{ channel: "CFILES", threadTs: "1700.9" }, "must not duplicate", [{ path: failUp.result.result.path, name: "fail.txt" }], null] });
  assert.match(String(failedPost.error ?? ""), /temporarily_unavailable/);
  assert.equal(plat.calls.slice(beforeFailPost).some((c) => c.path === "/api/chat.postMessage"), false);

  // Slack upload + card post, edit, cardEnded, 3-arg history(thread, before, limit), person, channel.
  const smallUp = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "upload", args: [{ name: "../../shot.txt" }] }, Buffer.from("payload-123"));
  const stagedPath = String(smallUp.result?.result?.path ?? "");
  const beforePost = plat.calls.length;
  const card = { type: "options", assignee: "lin@example.com", options: [{ label: "Accept" }] };
  const posted = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "post", args: [{ channel: "CFILES", threadTs: "1700.9" }, "attachment and card", [{ path: stagedPath, name: "shot.txt" }], card] });
  const postedCalls = plat.calls.slice(beforePost);
  assert.ok(postedCalls.some((c) => c.path === "/api/files.getUploadURLExternal") && postedCalls.some((c) => c.path === "/api/files.completeUploadExternal") && plat.uploadedBytes() > 0);
  assert.ok(postedCalls.find((c) => c.path === "/api/chat.postMessage")?.form.has("blocks"));
  assert.equal(existsSync(stagedPath), false);

  assert.equal((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "edit", args: [{ channel: "CFILES", threadTs: "1700.9" }, posted.result.result, "edited"] })).result?.result, true);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "history", args: [{ channel: "CFILES", threadTs: "1700.9" }, "1700.25", 1] })).result?.result?.map((m: any) => m.ts), ["1700.2"]);
  assert.equal((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "cardEnded", args: [{ channel: "CFILES", threadTs: "1700.9" }, posted.result.result, "closed", card, { why: "closed" }] })).result?.result, null);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "person", args: ["U1"] })).result?.result, { name: "Lin", email: "lin@example.com" });
  assert.equal((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "channel", args: ["C1"] })).result?.result, "general");

  // connect.bots cap 200-before-dedup & outsider refusal, plus connect.moved cleanup.
  assert.match(String((await ask(outsiderEp, host.id, addr, "w1", { method: "connect.bots", bots: ["U_EVIL"] })).error ?? ""), /not admitted|workspace/i);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.bots", bots: [...Array(200).fill("UREPEAT"), "UBLAST"] })).result, { ok: true });
  const evOf = (ch: string, user: string, text: string) => ({
    method: "connect.event",
    connect: { id: "sl-remote", origin: peerId },
    described: { kind: "slack", workspace: "w1", team: "T1", requireMention: false, bind: { runtime: "claude", profile: "cc" } },
    event: { type: "message", message: { channel: ch, ts: "1700000001.001", threadTs: "1700000001.001", user, text, addressed: true } },
  });
  const countCh = (ch: string) => rows<{ n: number }>(host.data, "SELECT count(*) AS n FROM thread_sessions m JOIN threads t ON t.id=m.thread WHERE t.channel=?", ch)[0]!.n;
  await ask(peerEp, host.id, addr, "w1", evOf("CSUPP", "UREPEAT", `suppressed${NOTICE_MARK}`));
  await ask(peerEp, host.id, addr, "w1", evOf("CBOUND", "UBLAST", `not-suppressed${NOTICE_MARK}`));
  assert.deepEqual([countCh("CSUPP"), countCh("CBOUND")], [0, 1]);
  assert.equal(readJson(join(host.data, "remote-connects.json"))[`sl-remote@${peerId}`]?.station, peerId);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.moved", connect: { id: "sl-remote", origin: peerId }, station: host.id })).result, { ok: true });
  assert.equal(readJson(join(host.data, "remote-connects.json"))[`sl-remote@${peerId}`], undefined);

  // Node-local vs Node-over-QUIC-to-Pion parity checks (R4–R7):
  const fsUp200 = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "upload", args: [{ name: "code.txt" }] }, Buffer.from("c"));
  plat.failNextFeishuFileReply(230001);
  assert.match(String((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "begin", args: ["ou_user_1", "code err", "", [{ path: fsUp200.result.result.path, name: "code.txt" }], null] })).error ?? ""), /230001|rate limited/i);

  const nodeRemote = new RemoteSurface(
    "sl-home",
    connectRef,
    host.id,
    { workspace: "w1", has: ["history", "userOf", "places", "peopleIn", "findNoticeInHistory", "findNoticeInHistoryV2"] } as any,
    async (_st, rq) => {
      const response = await ask(peerEp, host.id, addr, "w1", rq);
      if (response.error) throw new Error(response.error);
      return response.result;
    },
    null,
  );
  const slackRef = {
    botUserId: () => "UBOT",
    me: { botId: "B1" },
    botToken: "fixture",
    client: { api: async (op: string, params: any) => (await fetch(`${plat.origin}/api/${op}`, { method: "POST", body: new URLSearchParams(params) })).json() },
  };
  const summarise = (xs: any[]) => xs.map((x) => ({ ts: x.ts, bot: x.fromBot, files: (x.files ?? []).map((f: any) => f.name) }));
  assert.deepEqual(summarise(await nodeRemote.history({ channel: "CHISTORY", threadTs: "1700000000" }, "", 1)), summarise(await SlackSurface.prototype.history.call(slackRef, { channel: "CHISTORY", threadTs: "1700000000" }, "", 1)));
  assert.equal(await nodeRemote.userOf("lin@example.com"), "U1");
  assert.deepEqual(await nodeRemote.places(), [{ id: "C1", name: "general", kind: "channel" }]);
  assert.deepEqual(await nodeRemote.peopleIn("C1"), [{ id: "U1", name: "Lin", aka: "Lin Chen" }]);
  assert.deepEqual(await nodeRemote.findNoticeInHistory({ channel: "CNOTICE", threadTs: "1700.1" }, { proposalId: "p-42", sinceSec: 0, cursor: null, maxPages: 2 }), { ts: "1700.55", cursor: null, done: true });
  assert.deepEqual(await nodeRemote.history({ channel: "CTABLE", threadTs: "1500" }, "", 1), await SlackSurface.prototype.history.call(slackRef, { channel: "CTABLE", threadTs: "1500" }, "", 1));

  // Slack login cards (paste + device-code + ext-shared fail-closed) + 7100-char begin + >3500 edit false.
  const devPage = { domain: "example.com", url: "https://example.com/device", code: "TEST-CODE", paste: false };
  const loginShape = (bs: any[]) => ({ types: bs.map((b) => b.type), url: bs.flatMap((b) => b.elements ?? []).find((e) => e.url)?.url ?? null, hasCode: JSON.stringify(bs).includes("TEST-CODE") });
  for (const [ch, shown] of [["CLOGIN", true], ["CEXT", false], ["CFAIL", false]] as const) {
    const start = plat.calls.length;
    await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "post", args: [{ channel: ch, threadTs: "1700.1" }, "Sign in", [], { type: "login", login: "fixture", page: devPage }] });
    assert.deepEqual(loginShape(JSON.parse(plat.calls.slice(start).find((c) => c.path === "/api/chat.postMessage")!.form.get("blocks")!)), loginShape(loginBlocks("Sign in", "en", devPage, shown)));
  }
  const beforeLong = plat.calls.length;
  const longBegin = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "begin", args: ["CLONG", "a".repeat(7100), "", [], null] });
  const rootTs = longBegin.result?.result?.ts;
  assert.deepEqual(plat.calls.slice(beforeLong).filter((c) => c.path === "/api/chat.postMessage").map((c) => ({ chars: (c.form.get("text") ?? "").length, root: c.form.get("thread_ts") ?? "" })), [{ chars: 3500, root: "" }, { chars: 3500, root: rootTs }, { chars: 100, root: rootTs }]);
  const beforeSlLongEdit = plat.calls.length;
  assert.equal((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "edit", args: [{ channel: "C1", threadTs: "1700.1" }, "1700.2", "x".repeat(3501)] })).result?.result, false);
  assert.equal(plat.calls.slice(beforeSlLongEdit).filter((c) => c.path === "/api/chat.update").length, 0);

  // R7/R8 Feishu image-only, download JSON error, api binary + business error, history inline img, link href, 6001 begin, person/channel, option callback, mention rewrite.
  const chipStaged = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "upload", args: [{ name: "chip.png" }] }, CHIP_PNG);
  const beforeChip = plat.calls.length;
  const chipPost = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "post", args: [{ channel: "oc_room", threadTs: "omt_topic", replyTo: "om_attachment" }, "", [{ name: "chip.png", path: chipStaged.result.result.path }], null] });
  assert.equal(chipPost.result?.result, "om_file_receipt");
  assert.deepEqual(plat.calls.slice(beforeChip).filter((c) => c.path.endsWith("/om_attachment/reply")).map((c) => JSON.parse(c.body).msg_type), ["image"]);
  const goneDl = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "download", args: [{ id: "gone", name: "gone.png", size: 68, url: "feishu:image:om_file:gone" }], whole: true });
  assert.equal(goneDl.body, undefined);
  assert.match(String(goneDl.error ?? ""), /230001/);
  const apiBin = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "api", args: ["GET /open-apis/im/v1/messages/om_file/resources/chip", { type: "image" }], whole: true });
  assert.equal(apiBin.result?.result?.feishuFile?.contentType, "image/png");
  assert.equal(apiBin.result?.result?.answer, undefined);
  assert.deepEqual(apiBin.body, CHIP_PNG);
  // R8 P1-4: Feishu api JSON business code != 0 must fail.
  const apiBizErr = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "api", args: ["GET /open-apis/contact/v3/users/ou_absent", {}], whole: true });
  assert.match(String(apiBizErr.error ?? ""), /232001/);
  // R8 P1-2: Feishu options card button value passes real Node FeishuSurface.answered -> [["omt_review","Accept"]].
  const localFs = Object.assign(Object.create(FeishuSurface.prototype), { client: new FeishuClient("cli_fixture", "fixture", "feishu", plat.origin), appId: "cli_fixture", botUserId: () => "", lines: new Map(), asked: new Map(), names: new Map(), knownPerson: () => null, wasCalled: () => {}, threads: { topicRoot: () => null } });
  const beforeOpt = plat.calls.length;
  const optReceipt = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "post", args: [{ channel: "oc_fixture", threadTs: "omt_review", replyTo: "om_chosen" }, "Choose", [], { type: "options", options: [{ label: "Accept" }] }] });
  assert.equal(optReceipt.result?.result, "om_text");
  const outCard = JSON.parse(JSON.parse(plat.calls.slice(beforeOpt).find((c) => c.path.endsWith("/om_chosen/reply"))!.body).content);
  const btnVal = outCard.body.elements.find((e: any) => e.tag === "button").behaviors[0].value;
  const pressEvents: any[] = [];
  const pressAck = await (localFs as any).answered({ operator: { open_id: "ou_fixture" }, context: { open_chat_id: "oc_fixture", open_message_id: "om_text" }, action: { value: btnVal } }, "fixture", (e: any) => pressEvents.push(e.message));
  assert.deepEqual(pressEvents.map((e) => [e.threadTs, e.text]), [["omt_review", "Accept"]]);
  assert.equal(pressAck?.toast?.type, "success");
  assert.deepEqual(btnVal, questionCard("Choose", { type: "options", options: [{ label: "Accept" }] }, "omt_review", "en").body.elements.find((e: any) => e.tag === "button").behaviors[0].value);
  // R8 P1-3: Feishu post history extracts inline img attachment ref.
  const inlineHist = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "history", args: [{ channel: "oc_fixture", threadTs: "omt_inline" }, "", 10] });
  assert.deepEqual(inlineHist.result?.result?.map((r: any) => ({ text: r.text, files: (r.files ?? []).map((f: any) => f.url) })), [{ text: "Diagram", files: ["feishu:image:om_inline:img_review"] }]);
  // R8 P2-2: Feishu outbound `<at id=ou_fixture></at>` rewritten to `<at user_id="ou_fixture"></at>`.
  const beforeMention = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "post", args: [{ channel: "oc_fixture", threadTs: "omt_review", replyTo: "om_chosen" }, "Update <at id=ou_fixture></at>", [], null] });
  const mentionMd = JSON.parse(JSON.parse(plat.calls.slice(beforeMention).find((c) => c.path.endsWith("/om_chosen/reply"))!.body).content).zh_cn.content[0][0].text;
  assert.equal(mentionMd, 'Update <at user_id="ou_fixture"></at>');
  // R8 P1-5 & R9 P2: Slack api("files.info") returns files refs, and Slack standsAt says where the thread stands only under the bot's
  // own newest message (chat.update), never in a message of its own, taking the line before back first.
  const slFileApi = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "api", args: ["files.info", { file: "FREVIEW" }], whole: true });
  assert.deepEqual(slFileApi.result?.result?.files?.map((f: any) => f.id), ["FREVIEW"]);
  const beforeStands = plat.calls.length;
  const standsThread = { channel: "CREVIEW", threadTs: "17700.1" };
  const standsAt = async (st: unknown) => assert.ok(!(await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "standsAt", args: [standsThread, st] })).error);
  // Nothing of the bot's in the thread: nothing is said.
  await standsAt({ kind: "done", words: "Finished" });
  assert.ok(!(await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "post", args: [standsThread, "Built", [], null] })).error);
  const call = async (op: string, args: unknown[]) => assert.ok(!(await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op, args })).error);
  const blocksOf = (c: { form: URLSearchParams }) => c.form.get("blocks") ?? "";
  await standsAt({ kind: "need", words: "Please review" });
  // The bot's message edited keeps the line under it; working again takes the line back.
  const builtTs = plat.calls.slice(beforeStands).find((c) => c.path === "/api/chat.update")!.form.get("ts")!;
  await call("edit", [standsThread, builtTs, "Built again"]);
  await call("working", [standsThread, "17700.1", "Thinking", null]);
  await standsAt({ kind: "done", words: "Finished" });
  await standsAt(null);
  const standsCalls = plat.calls.slice(beforeStands).filter((c) => ["/api/chat.postMessage", "/api/chat.update", "/api/chat.delete"].includes(c.path));
  assert.deepEqual(standsCalls.map((c) => c.path.slice(5)), ["chat.postMessage", "chat.update", "chat.update", "chat.update", "chat.update", "chat.update"]);
  assert.ok(standsCalls.slice(1).every((c) => c.form.get("ts") === builtTs), "all in place on the bot's message");
  assert.match(blocksOf(standsCalls[1]!), /Please review/);
  assert.match(blocksOf(standsCalls[2]!), /Built again/);
  assert.match(blocksOf(standsCalls[2]!), /Please review/, "the edit keeps the line under it");
  assert.match(blocksOf(standsCalls[3]!), /Built again/);
  assert.doesNotMatch(blocksOf(standsCalls[3]!), /Please review/, "working again takes the line back");
  assert.match(blocksOf(standsCalls[4]!), /Finished/);
  assert.doesNotMatch(blocksOf(standsCalls[5]!), /Finished|Please review/);
  // R9 P1-6: Feishu flat DM follow-up options card sends single POST keeping established thread_ts (no PATCH override).
  const flatBegun = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "begin", args: ["ou_flat", "First", "", [], null] });
  const flatThread = flatBegun.result.result.thread;
  const beforeFlatCard = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "post", args: [flatThread, "Choose", [], { type: "options", options: [{ label: "Accept" }] }] });
  const flatCardRoutes = plat.calls.slice(beforeFlatCard).filter((c) => c.path.startsWith("/open-apis/im/v1/messages")).map((c) => ({ path: c.path, t: JSON.parse(JSON.parse(c.body).content).body.elements.find((e: any) => e.tag === "button").behaviors[0].value.t }));
  assert.deepEqual(flatCardRoutes, [{ path: "/open-apis/im/v1/messages", t: flatThread.threadTs }]);

  // Feishu history photo + link notice + 6001 begin + person/channel + Group places + session/skill regressions.
  const photoHist = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "history", args: [{ channel: "oc_fixture", threadTs: "omt_photo" }, "", 10] });
  assert.deepEqual(photoHist.result?.result?.map((r: any) => ({ text: r.text, files: (r.files ?? []).map((f: any) => f.url) })), [{ text: "hello", files: [] }, { text: "", files: ["feishu:image:om_img:chip"] }]);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "findNoticeInHistory", args: [{ channel: "oc_room", threadTs: "omt_link" }, { proposalId: "r6", sinceSec: 0, cursor: null, maxPages: 1 }] })).result?.result, { ts: "om_link", cursor: null, done: true });
  const beforeFsLongBegin = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "begin", args: ["ou_flat", "R".repeat(6001), "", [], null] });
  assert.deepEqual(plat.calls.slice(beforeFsLongBegin).filter((c) => c.path === "/open-apis/im/v1/messages").map((c) => { const b = JSON.parse(c.body); return [b.msg_type, JSON.parse(b.content).zh_cn.content[0][0].text.length]; }), [["post", 6000], ["post", 1]]);
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "person", args: ["ou_fixture"] })).result?.result, { name: "Fixture Person", email: "fixture@example.com" });
  assert.equal((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "channel", args: ["oc_fixture"] })).result?.result, "Fixture room");
  assert.deepEqual((await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "grp", origin: host.id }, op: "places", args: [] })).result?.result, []);
  for (const [op, args] of [["download", [{ id: "f1", name: "note.txt", size: 5, url: "space/f1" }]], ["history", [{ channel: "space", threadTs: "123" }, "", 10]], ["post", [{ channel: "space", threadTs: "123" }, "Hello", [], null]], ["begin", ["space", "Hello", "", [], null]]] as const) {
    const gr = await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "grp", origin: host.id }, op, args, whole: true });
    assert.notEqual(gr.error, "that connect has no such call", `group ${op} must dispatch through GroupBridge`);
  }
  // R16 P1: Slack & Feishu `connect.call working` dispatch to real platform endpoints (`agents.sessions.setStatus`, CardKit + interactive + done, never DELETE: FB-145).
  const beforeWork = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "working", args: [{ channel: "CWORK", threadTs: "1700.5" }, "1700.5", "Thinking", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "working", args: [{ channel: "CWORK", threadTs: "1700.5" }, "1700.5", "", null] });
  const slackWork = plat.calls.slice(beforeWork).filter((c) => c.path === "/api/agents.sessions.setStatus");
  assert.deepEqual(slackWork.map((c) => new URLSearchParams(c.body).get("status")), ["processing", "active"]);
  const beforeFsWork = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "working", args: [{ channel: "oc_fixture", threadTs: "om_reply" }, "om_reply", "Thinking", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "working", args: [{ channel: "oc_fixture", threadTs: "om_reply" }, "om_reply", "Running", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "working", args: [{ channel: "oc_fixture", threadTs: "om_reply" }, "om_reply", "", null] });
  const fsWorkCalls = plat.calls.slice(beforeFsWork).filter((c) => c.path.startsWith("/open-apis/cardkit/v1/cards") || c.path.startsWith("/open-apis/im/v1/messages/"));
  assert.deepEqual(fsWorkCalls.map((c) => c.path), [
    "/open-apis/cardkit/v1/cards",
    "/open-apis/im/v1/messages/om_reply/reply",
    "/open-apis/cardkit/v1/cards/card_work_1",
    "/open-apis/cardkit/v1/cards/card_work_1",
  ]);
  assert.equal(JSON.parse(fsWorkCalls[3]!.body).sequence, 2);
  assert.equal(JSON.parse(fsWorkCalls[1]!.body).msg_type, "interactive");

  // R17 P2: Slack `missing_scope` fallback adds & removes eyes on the SAME reply message `100.09` (never root `100.01`).
  const beforeMiss = plat.calls.length;
  // The work moving on to a newer message takes the eyes off the one before first: none left behind.
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "working", args: [{ channel: "CMISS", threadTs: "100.01" }, "100.09", "Thinking", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "working", args: [{ channel: "CMISS", threadTs: "100.01" }, "100.10", "Running", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: connectRef, op: "working", args: [{ channel: "CMISS", threadTs: "100.01" }, null, "", null] });
  const rxCalls = plat.calls.slice(beforeMiss).filter((c) => c.path === "/api/reactions.add" || c.path === "/api/reactions.remove");
  assert.deepEqual(rxCalls.map((c) => [c.path, new URLSearchParams(c.body).get("timestamp")]), [
    ["/api/reactions.add", "100.09"],
    ["/api/reactions.remove", "100.09"],
    ["/api/reactions.add", "100.10"],
    ["/api/reactions.remove", "100.10"],
  ]);

  // R17 P2: Feishu background turn (no trigger messageTs) sends 0 requests; turn that spoke updates card via PUT (no DELETE).
  // Both workers must finish their startup API calls before we count requests.
  await plat.waitFeishuWorkersReady(2);
  const beforeFsBg = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-home", origin: host.id }, op: "working", args: [{ channel: "oc_fixture", threadTs: "om_reply" }, null, "Thinking", null] });
  assert.equal(plat.calls.slice(beforeFsBg).filter((c) => c.path.startsWith("/open-apis/")).length, 0);
  const beforeFsSpoke = plat.calls.length;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, flatThread.threadTs, "Thinking", null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "post", args: [flatThread, "Replied", [], null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, null, "", null] });
  const fsSpokeCalls = plat.calls.slice(beforeFsSpoke);
  assert.deepEqual(fsSpokeCalls.filter((c) => c.path.startsWith("/open-apis/cardkit/v1/cards")).map((c) => c.path), ["/open-apis/cardkit/v1/cards", "/open-apis/cardkit/v1/cards/card_work_1"]);
  // R18 P2: flat DM (`directThreads: false`) sends interactive status card to main chat `/open-apis/im/v1/messages`, NOT `/reply`.
  assert.ok(fsSpokeCalls.some((c) => c.path === "/open-apis/im/v1/messages" && JSON.parse(c.body).msg_type === "interactive"));
  assert.equal(fsSpokeCalls.some((c) => c.path.endsWith("/reply")), false);

  // R18 P2: Feishu card-creation vs `post` & `done` interleaving races (both end with PUT Done card, never DELETE or stuck Working).
  // Race 1: `post` arrives while `cardkit/v1/cards` is in flight, then `done` after card creation completes.
  const hold1 = plat.holdNextCardkit();
  const beforeRace1 = plat.calls.length;
  const open1 = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, flatThread.threadTs, "Working", null] });
  await hold1.onEntered;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "post", args: [flatThread, "During open", [], null] });
  hold1.release();
  await open1;
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, null, "", null] });
  const r1Calls = plat.calls.slice(beforeRace1);
  assert.deepEqual(r1Calls.filter((c) => c.path.startsWith("/open-apis/cardkit/v1/cards")).map((c) => c.path), ["/open-apis/cardkit/v1/cards", "/open-apis/cardkit/v1/cards/card_work_1"]);

  // Race 2: BOTH `post` and `done` arrive while `cardkit/v1/cards` is in flight, plus intermediate `"Reading files"` + `page_url` + Turn 2!
  const hold2 = plat.holdNextCardkit();
  const beforeRace2 = plat.calls.length;
  const pageUrl = "https://app.example/o/w1/st1/c-r19";
  const open2 = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, flatThread.threadTs, "Working", pageUrl] });
  await hold2.onEntered;
  const mid2 = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, flatThread.threadTs, "Reading files", pageUrl] });
  await new Promise((r) => setTimeout(r, 40));
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "post", args: [flatThread, "Fast reply", [], null] });
  const done2 = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, null, "", pageUrl] });
  await new Promise((r) => setTimeout(r, 40));
  // Turn 2 starts while Turn 1 card creation is still blocked -> FIFO gate ensures Turn 2 opens a 2nd independent card!
  const open3 = ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, flatThread.threadTs, "Turn 2", pageUrl] });
  // Wait past the 1s Feishu status-card throttle window (`station/src/feishu/status.ts` MIN_INTERVAL_MS = 1000)
  // before releasing `hold2` so queued `mid2` ("Reading files") flushes instead of being superseded by `done2`.
  await new Promise((r) => setTimeout(r, 1050));
  hold2.release();
  await Promise.all([open2, mid2, done2, open3]);
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "post", args: [flatThread, "Turn 2 reply", [], null] });
  await ask(peerEp, host.id, addr, "w1", { method: "connect.call", connect: { id: "fs-flat", origin: host.id }, op: "working", args: [{ channel: "oc_flat", threadTs: flatThread.threadTs }, null, "", pageUrl] });
  const r2Calls = plat.calls.slice(beforeRace2);
  const r2Creates = r2Calls.filter((c) => c.path === "/open-apis/cardkit/v1/cards");
  const r2Puts = r2Calls.filter((c) => c.path === "/open-apis/cardkit/v1/cards/card_work_1").map((c) => JSON.parse(JSON.parse(c.body).card.data));
  assert.equal(r2Creates.length, 2, "two consecutive turns must open 2 independent CardKit cards");
  assert.ok(r2Puts.some((d) => d.config?.summary?.content === "Reading files"), "intermediate Reading files progress preserved");
  const doneCards = r2Puts.filter((d) => String(d.config?.summary?.content ?? "").startsWith("Done · took "));
  assert.equal(doneCards.length, 2, "both turns finalize with elapsed Done card");
  assert.ok(doneCards.every((d) => String(d.body?.elements?.[0]?.content ?? "").includes(`[Execution history](${pageUrl})`)), "Done card includes clickable history link");

  const createdPreset = await ask(peerEp, host.id, addr, "w1", { method: "session.create.preset", session: "parent-1", key: "k-preset-1", runtime: "claude", title: "Preset Chat", presetCopy: { id: "p1", name: "MyPreset", dirs: [], instructions: "Be brief", model: { runtime: "claude" } } });
  assert.ok(typeof createdPreset.result?.session === "string" && createdPreset.result.session !== "");
  const createdSpeed = await ask(peerEp, host.id, addr, "w1", { method: "session.create.preset.speed", session: "parent-1", key: "k-preset-speed-1", runtime: "claude", speed: "fast", title: "Fast Preset Chat", presetCopy: { id: "p2", name: "FastPreset", dirs: [], instructions: "Go fast", model: { runtime: "claude", speed: "fast" } } });
  assert.deepEqual(rows<{ speed: string; fast: number }>(host.data, "SELECT speed, fast FROM sessions WHERE key=?", createdSpeed.result.session).map((r) => ({ speed: r.speed, fast: r.fast })), [{ speed: "fast", fast: 1 }]);
  assert.match(String((await ask(peerEp, host.id, addr, "w1", { method: "session.list", session: "parent-1", args: { limit: 20 } })).result?.text ?? ""), /Fast Preset Chat/);
  assert.match(String((await ask(peerEp, host.id, addr, "w1", { method: "skill.read", session: "parent-1", name: "demo-skill", file: "NOTES" })).result?.text ?? ""), /# Notes/);
});
