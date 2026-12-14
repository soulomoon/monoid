import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { WebSocket } from "ws";
import { decodeHubStream, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, FLAG_ZSTD, HUB_RESET, HUB_STREAM_CHUNK_MAX, HUB_STREAM_WINDOW, type HubStreamFrame } from "../../../../shared/hub-stream-frame.ts";
import { entryHash, type Entry } from "../../../../shared/lock.ts";
import { key } from "../../../../station/test/lock-chains.ts";
import { verifyHubPqSignature } from "../../../../station/src/mesh/hub-client.ts";
import { hubHelloSignMessage } from "../../../../station/src/mesh/hub-protocol.ts";
import { closers, fresh, given, http, launch, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { makeGrantKeysAndSigner } from "./member-door.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
setupRetireHarness();

test("Pion serves real member streams after cloud token and ML-DSA-87 proof", { skip, timeout: 30_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const pending = ["fixture-finish", "fixture-abort"].map((id) => ({
    id, kind: "slack", enabled: false, workspace: "w1", bind: { runtime: "claude" },
    slack: { appToken: "xapp-fixture", botToken: "xoxb-" + id },
    hubTransfer: { token: "transfer-token-" + id, enabled: true, described: {} },
  }));
  const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-test" }, models: ["claude-opus-5-5"] }];
  const driveRoot = fresh("hub-drive");
  const station = stationDir({ language: "en", maxNudges: 0, profiles, connects: pending, drive: { roots: [driveRoot] } });
  const fakeBin = mkdtempSync(join(tmpdir(), "stillfail-hub-claude-"));
  const finishFlag = join(fakeBin, "finish");
  writeFileSync(join(fakeBin, "claude"), `#!/bin/sh\nwhile [ ! -f "${finishFlag}" ]; do sleep 0.1; done\nexit 0\n`);
  chmodSync(join(fakeBin, "claude"), 0o755);
  closers.push(() => rmSync(fakeBin, { recursive: true, force: true }));
  const hubConnects = pending.map((c) => ({
    connectId: c.id, fingerprint: createHash("sha256").update("slack\n" + c.slack.botToken).digest("hex"),
    enabled: false, leaseHeld: false,
  }));
  const peer = "a".repeat(64);
  const nonces = new Map<WebSocket, string>();
  const controls: Record<string, any>[] = [];
  const frames: HubStreamFrame[] = [];
  const tokenRequests: { station: string; fingerprint: string }[] = [];
  let conn: WebSocket | null = null;
  let presence: WebSocket | null = null;
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const authority = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const state = {
    workspace: "w1", workspace_name: "Test", name: "test", grant_keys: grantKeys, revocations: [],
    peers: [{ id: station.id, name: "test", ips: [] }, { id: peer, name: "peer", ips: [] }],
    relay_url: "", relay_urls: [], hub: { url: `ws://${authority}/hub`, workspaces: ["w1"] },
  };
  server.on("request", async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/stations/hub/token") return void res.writeHead(404).end();
    const parts: Buffer[] = [];
    for await (const b of req) parts.push(b);
    const json = JSON.parse(Buffer.concat(parts).toString());
    tokenRequests.push({ station: String(req.headers["x-stillfail-station"]), fingerprint: json.pk_sha256 });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      hub_url: state.hub.url, token: "test-hub-token",
      expires_at: Math.floor(Date.now() / 1000) + 1200, workspaces: state.hub.workspaces,
    }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.startsWith("/v1/stations/connect")) {
        presence = ws;
        ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
        ws.send(JSON.stringify({ type: "state", ...state }));
        return;
      }
      conn = ws;
      const nonce = `pion-test-${nonces.size}`;
      nonces.set(ws, nonce);
      ws.on("message", (m, bin) => {
        if (bin) {
          const frame = decodeHubStream(m as Buffer);
          if (frame !== null) frames.push(frame);
          return;
        }
        const f = JSON.parse(String(m));
        controls.push(f);
        if (f.type === "hello") {
          ws.send(JSON.stringify({ type: "welcome", protocol: 1, hubId: "test", station: f.station, epoch: f.epoch, caps: ["streams-v1", "connectors"] }));
        } else if (f.type === "connect.list") {
          assert.equal(f.workspace, "w1");
          ws.send(JSON.stringify({ type: "connect.list.ok", id: f.id, connects: hubConnects }));
        } else if (f.type === "connect.call") {
          ws.send(JSON.stringify({ type: "connect.call.ok", id: f.id, result: f.method === "post" ? "100.99" : null }));
        } else if (f.type === "ping") ws.send(JSON.stringify({ type: "pong", id: f.id }));
      });
      ws.send(JSON.stringify({ type: "challenge", nonce }));
    });
  });
  closers.push(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });
  mkdirSync(join(station.data, "mesh"), { recursive: true });
  writeFileSync(join(station.data, "mesh", "cloud.json"), JSON.stringify({ origin: `http://${authority}`, station: station.id, ...state }));
  const running = await launch(station.data, station.app, {
    PATH: `${fakeBin}:${process.env.PATH!}`, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: `http://${authority}/slack`,
  });
  const detail = () => `controls=${controls.map((f) => f.type)} frames=${frames.map((f) => `${f.kind}:${f.id}`)} requests=${JSON.stringify(tokenRequests)} ${running.err()}`;
  const hello = await given("Hub hello", () => controls.find((f) => f.type === "hello"), detail);
  const ws = await given("Hub socket", () => conn, detail);
  assert.deepEqual(hello.caps, ["streams-v1", "connectors"]);
  assert.deepEqual(hello.workspaces, ["w1"]);
  assert.equal(hello.token, "test-hub-token");
  assert.ok(verifyHubPqSignature(hello.publicKey, hubHelloSignMessage(nonces.get(ws)!, station.id, hello.epoch, ["w1"]), hello.signature));
  assert.deepEqual(tokenRequests, [{ station: station.id, fingerprint: createHash("sha256").update(Buffer.from(hello.publicKey, "base64url")).digest("hex") }]);
  const cloud = await given("presence socket", () => presence, detail);
  const send = (frame: HubStreamFrame) => ws.send(encodeHubStream(frame));
  const control = (frame: object) => ws.send(JSON.stringify(frame));
  const open = (id: number, path: string, sse: boolean, credential = signMemberJwt("w1", peer), headers: [string, string][] = []) =>
    send({ id, kind: "OPEN", workspace: "w1", station: station.id, flags: FLAG_FIN | (sse ? FLAG_SSE_PRIO : 0),
      meta: { method: "GET", path, headers, credential, sse }, body: new Uint8Array() });
  const head = (id: number) => given("response " + id, () => frames.find((f) => f.kind === "RES" && f.id === id), detail);
  const text = (id: number) => frames.flatMap((f) => (f.id === id && (f.kind === "RES" || f.kind === "DATA")) ||
    (f.kind === "MDATA" && f.targets.includes(id)) ? [f.flags & FLAG_ZSTD ? zstdDecompressSync(f.body) : Buffer.from(f.body)] : []).join("");
  control({ type: "ask.in", id: "describe", workspace: "w1", from: peer, request: { method: "describe" } });
  const described = await given("S2S describe", () => controls.find((f) => f.type === "reply" && f.id === "describe"), detail);
  assert.equal(described.result?.protocol, 1, JSON.stringify(described));

  // A command may end a line halfway through a character. A malformed text frame
  // would lose this reply and tear down the socket for every other request.
  const task = { session: "chat:tail", key: "tail" };
  const askTask = async (method: string, args: object) => {
    control({ type: "ask.in", id: method, workspace: "w1", from: peer, request: { method, ...args } });
    const answer = await given<Record<string, any>>(method, () => controls.find((f) => f.type === "reply" && f.id === method)
      ?? (ws.readyState === ws.OPEN ? null : { error: "Hub socket closed during " + method }), detail);
    assert.equal(answer.error, undefined, detail());
    return answer.result;
  };
  assert.equal((await askTask("task.prepare", { ...task, spec: { command: "true" } })).prepared, true);
  const job = "remote_" + createHash("sha256").update(JSON.stringify(["w1", peer, task.session, task.key])).digest("hex");
  const raw = Buffer.concat([Buffer.alloc(757, 97), Buffer.from([0xe7, 10]), Buffer.from("中文🌱\n")]);
  const log = join(station.data, "jobs", "logs", job + ".log");
  mkdirSync(join(station.data, "jobs", "logs"), { recursive: true });
  writeFileSync(log, raw);
  const jobs = new DatabaseSync(join(station.data, "stillfail.db"), { timeout: 5000 });
  try {
    jobs.prepare("INSERT INTO jobs(id,session_key,name,command,cwd,token,state,exit_code,started_at,ended_at,log) VALUES(?,?,'tail','true',?,'job-tail','exited',0,1,2,?)")
      .run(job, "remote:w1:" + peer + ":" + task.session, station.data, log);
  } finally { jobs.close(); }
  const expected = raw.toString("utf8").slice(0, -1);
  assert.equal((await askTask("task.get", task)).log, expected);
  assert.equal((await askTask("task.gets", { tasks: [task] })).tasks[0].result.log, expected);
  assert.equal((await askTask("task.log", { ...task, lines: 1 })).log, "中文🌱");
  assert.deepEqual(readFileSync(log), raw);
  assert.equal(conn, ws);
  assert.doesNotMatch(running.err(), /missing id/);

  control({ type: "inbox.msg", workspace: "w1", seq: 1, msgId: "test-mailbox", from: peer, request: { method: "describe" } });
  await given("durable mailbox acknowledgement", () => controls.some((f) => f.type === "inbox.ack" && f.seq === 1), detail);
  assert.equal(described.result?.connectors, true);
  assert.ok(Array.isArray(described.result?.models));
  assert.ok(Array.isArray(described.result?.namedModels));
  control({ type: "ask.in", id: "connector-list", workspace: "w1", from: "hub",
    request: { method: "connect.list", workspace: "w1", fingerprint: "a".repeat(64) } });
  const duplicate = await given("connector fingerprint answer", () => controls.find((f) => f.type === "reply" && f.id === "connector-list"), detail);
  assert.deepEqual(duplicate.result, { has: false });
  const connector = { kind: "slack", workspace: "w1", team: "T-fixture", mode: "multi-session",
    requireMention: true, bind: { runtime: "claude", profile: "cc" }, has: ["post", "edit", "working"], mention: ["<@", ">"] };
  control({ type: "inbox.msg", workspace: "w1", seq: 2, msgId: "connect:support:fixture", from: "hub",
    request: { type: "connect.event", connect: "support@hub", described: connector,
      event: { type: "message", message: { channel: "C-fixture", threadTs: "100.2", ts: "100.2", addressed: true, user: "U-fixture", text: "Hub fixture" } } } });
  await given("connector mailbox acknowledgement", () => controls.some((f) => f.type === "inbox.ack" && f.seq === 2), detail);
  // R18 P1 + R20 P2: Hub connector advertising `working` receives `working` -> `post` -> `working("")` with non-empty `page_url` (`params[3]`).
  await given("Hub received working start with page_url", () => controls.some((f) => f.type === "connect.call" && f.method === "working" && f.params?.[2] === "working" && typeof f.params?.[3] === "string" && f.params[3].includes(`/o/w1/${station.id}/`)), detail);
  const hubSess = (() => {
    const d = new DatabaseSync(join(station.data, "stillfail.db"), { readOnly: true });
    try { return d.prepare("SELECT s.token FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel='C-fixture'").get() as { token: string }; }
    finally { d.close(); }
  })();
  await fetch(`http://127.0.0.1:${running.door}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${hubSess.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to: "C-fixture/100.2", text: "Hub reply", kind: "all_done", done: "replied" } } }),
  });
  writeFileSync(finishFlag, "1");
  await given("Hub received working -> post -> working('') with page_url", () => {
    const seq = controls.filter((f) => f.type === "connect.call" && f.connectId === "support").map((f) => [f.method, f.method === "working" ? f.params?.[2] : null, f.method === "working" ? f.params?.[3] : null]);
    return seq.some(([m, s, p]) => m === "working" && s === "working" && typeof p === "string" && p.includes(`/o/w1/${station.id}/`)) &&
      seq.some(([m]) => m === "post") &&
      seq.some(([m, s, p]) => m === "working" && s === "" && typeof p === "string" && p.includes(`/o/w1/${station.id}/`));
  }, detail);
  control({ type: "inbox.msg", workspace: "w1", seq: 3, msgId: "connect:malformed", from: "hub",
    request: { type: "connect.event", described: connector, event: { type: "message" } } });
  control({ type: "inbox.msg", workspace: "w1", seq: 4, msgId: "mailbox-after-malformed", from: peer, request: { method: "describe" } });
  await given("the mailbox advances past a rejected connector event", () => controls.some((f) => f.type === "inbox.ack" && f.seq === 4), detail);
  assert.equal(conn, ws);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(controls.filter((f) => f.type === "hello").length, 1);
  const savedConnects = JSON.parse(readFileSync(join(station.data, "remote-connects.json"), "utf8"));
  assert.equal(savedConnects["support@hub.w1"]?.connectId, "support");
  const inbound = new DatabaseSync(join(station.data, "stillfail.db"), { readOnly: true });
  try {
    assert.equal(inbound.prepare("SELECT text FROM entries WHERE ts = '100.2' AND author = 'U-fixture'").get()?.text, "Hub fixture");
  } finally { inbound.close(); }
  open(1, "/admin/api/events?running=1&noping=1&host=1", true);
  const h1 = await head(1);
  assert.ok(h1.kind === "RES" && h1.meta.status === 200 && h1.flags & FLAG_SSE_PRIO);
  assert.equal(Object.fromEntries(h1.meta.headers)["stillfail-follows"], "running");
  assert.equal(Object.fromEntries(h1.meta.headers)["stillfail-live-rates"], "1");
  const cursor = await given("real made and cursor", () => text(1).includes("event: made") && /^id: (.+)$/m.exec(text(1))?.[1], detail);
  const cam = signMemberJwt("w1", peer, "viewer", { sub: "user-cam", email: "cam@example.com" });
  open(2, "/admin/api/events?noping=1&since=" + cursor, true, cam);
  const h2 = await head(2);
  assert.ok(h2.kind === "RES");
  assert.equal(Object.fromEntries(h2.meta.headers)["stillfail-resumed"], "1");
  // The resume head reports the log at join time. Events can arrive after the requested cursor.
  const resumedHead = Object.fromEntries(h2.meta.headers)["stillfail-head"];
  assert.match(resumedHead, /^[^.]+[.]\d+$/);
  const [epoch, requestedSeq] = cursor.split(".");
  const [resumedEpoch, headSeq] = resumedHead.split(".");
  assert.equal(resumedEpoch, epoch);
  assert.ok(BigInt(headSeq) >= BigInt(requestedSeq), `resume head ${resumedHead} precedes ${cursor}`);
  await given("station host sample", () => text(1).includes("event: host"), detail);
  control({ type: "state.event", workspace: "w1", kind: "ways", key: "record", seq: 1, from: peer,
    value: { relays: [], off: [], at: 110, station: peer }, deleted: false });
  const ways = await given("workspace ways multicast", () => frames.find((f) =>
    f.kind === "MDATA" && f.targets.includes(1) && f.targets.includes(2) && /^event: ways$/m.test(Buffer.from(f.body).toString())), detail);
  assert.ok(ways.kind === "MDATA" && ways.flags === FLAG_SSE_PRIO);
  open(3, "/admin/api/overview", false, "invalid");
  const h3 = await head(3);
  assert.ok(h3.kind === "RES" && h3.meta.status === 401 && h3.flags & FLAG_FIN);
  // The one contract of a GET's OPEN the Pion client core is held to as well (pion/client-core/test/fixtures/hub-open.json):
  // each case sent as written, only this run's stream, workspace, station, credential and drive root filled in.
  const contract = JSON.parse(readFileSync(new URL("../../../client-core/test/fixtures/hub-open.json", import.meta.url), "utf8")) as {
    cases: { name: string; method: string; path: string; headers: [string, string][]; sse: boolean; priority: number; fin: boolean; body: string;
      expect_station_ok: boolean; expect_rst: number | null }[];
  };
  assert.ok(contract.cases.some((c) => !c.expect_station_ok) && contract.cases.some((c) => c.expect_station_ok));
  for (const [i, c] of contract.cases.entries()) {
    const id = 200 + i;
    send({ id, kind: "OPEN", workspace: "w1", station: station.id, flags: (c.fin ? FLAG_FIN : 0) | c.priority,
      meta: { method: c.method, path: c.path.replaceAll("<test_root>", encodeURIComponent(driveRoot)), headers: c.headers,
        credential: signMemberJwt("w1", peer), sse: c.sse },
      body: Buffer.from(c.body) });
    const answer = await given("contract " + c.name, () => frames.find((f) => f.id === id && (f.kind === "RES" || f.kind === "RST")), detail);
    if (!c.expect_station_ok) {
      assert.ok(answer.kind === "RST" && answer.code === c.expect_rst && answer.flags === c.priority, `${c.name}: ${JSON.stringify(answer)}`);
      continue;
    }
    assert.ok(answer.kind === "RES" && answer.meta.status >= 200 && answer.meta.status < 300 && (answer.flags & FLAG_SSE_PRIO) === c.priority,
      `${c.name}: ${JSON.stringify(answer)} ${text(id)}`);
    // (a watched folder says something only as it changes: changed until it does)
    let poke = 0;
    await given("contract data " + c.name, () => {
      if (c.path.includes("<test_root>")) writeFileSync(join(driveRoot, "contract.txt"), String(poke++));
      return /^(event|data): /m.test(text(id));
    }, detail);
    send({ id, kind: "RST", flags: c.priority, code: HUB_RESET.CANCEL, reason: "" });
  }
  const page = "batch text ".repeat(2_200);
  const db = new DatabaseSync(join(station.data, "stillfail.db"), { timeout: 5000 });
  const thread = (() => {
    try {
      db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('batch','chat','batch','Batch','lin','claude','cc',?,'test',1,1,'w1')").run(station.data);
      const row = db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_by,created_at,home) VALUES('chat','CHAT','999.000001','Batch','lin',1,'batch') RETURNING id").get()!;
      const id = Number(row.id);
      db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'batch','chat',1)").run(id);
      db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES(?,1,'message','agent','batch',?,2)").run(id, page);
      return id;
    } finally { db.close(); }
  })();
  const writes = [
    ["/threads/" + thread + "/read", { n: 1 }, "read"],
    ["/threads/" + thread + "/hidden", { hidden: true }, "hidden"],
    ["/threads/" + thread + "/muted", { muted: true }, "muted"],
    ["/sessions/batch/pin", {}, "pin"],
    ["/stars", { stars: { model: { rev: 1, at: 10, on: true } } }, "stars"],
    ["/board/drafts", { drafts: [{ id: "draft", owner: "user-lin", rev: 1, gone: true, updatedAt: 1 }] }, "boardDrafts"],
  ] as const;
  for (const [i, [path, body, event]] of writes.entries()) {
    const id = 10 + i;
    send({ id, kind: "OPEN", workspace: "w1", station: station.id, flags: FLAG_FIN,
      meta: { method: "PUT", path: "/admin/api" + path, headers: [], credential: signMemberJwt("w1", peer), sse: false },
      body: Buffer.from(JSON.stringify(body)) });
    const result = await head(id);
    assert.ok(result.kind === "RES" && result.meta.status === 200, JSON.stringify(result));
    await given("private " + event, () => text(1).includes("event: " + event), detail);
  }
  for (const [, , event] of writes) assert.ok(!text(2).includes("event: " + event));
  send({ id: 16, kind: "OPEN", workspace: "w1", station: station.id, flags: FLAG_FIN,
    meta: { method: "PUT", path: "/admin/api/threads/" + thread + "/read", headers: [], credential: cam, sse: false },
    body: Buffer.from('{"n":2}') });
  const viewerWrite = await head(16);
  assert.ok(viewerWrite.kind === "RES" && viewerWrite.meta.status === 200);
  await given("viewer read mark", () => text(2).includes("cam@example.com"), detail);
  assert.ok(!text(1).includes("cam@example.com"));
  const upload = Buffer.from(JSON.stringify({ gets: Array(16).fill(`/threads/${thread}/entries`), padding: "z".repeat(320 * 1024) }));
  send({ id: 4, kind: "OPEN", workspace: "w1", station: station.id, flags: 0,
    meta: { method: "POST", path: "/admin/api/batch", headers: [["accept", "application/x-ndjson"]], credential: signMemberJwt("w1", peer), sse: false }, body: new Uint8Array() });
  function uploadRange(start: number, end: number) {
    for (let at = start; at < end; at += HUB_STREAM_CHUNK_MAX) {
      const to = Math.min(end, at + HUB_STREAM_CHUNK_MAX);
      const body = zstdCompressSync(upload.subarray(at, to));
      assert.ok(body.length < to - at);
      send({ id: 4, kind: "DATA", flags: FLAG_ZSTD | (to === upload.length ? FLAG_FIN : 0), body });
    }
  }
  uploadRange(0, HUB_STREAM_WINDOW);
  const win = await given("Pion credit for compressed upload", () => frames.find((f) => f.kind === "WIN" && f.id === 4), detail);
  assert.ok(win.kind === "WIN");
  assert.equal(win.credit, HUB_STREAM_WINDOW / 2);
  uploadRange(HUB_STREAM_WINDOW, upload.length);
  const h4 = await head(4);
  assert.ok(h4.kind === "RES" && h4.meta.status === 200);
  let credited = HUB_STREAM_WINDOW;
  let consumed = 0;
  let next = 0;
  let compressed = 0;
  const download: Buffer[] = [];
  await given("Pion batch crosses a compressed credit window", () => {
    for (; next < frames.length; next++) {
      const f = frames[next]!;
      if (f.id !== 4 || (f.kind !== "DATA" && f.kind !== "RES")) continue;
      const body = f.flags & FLAG_ZSTD ? zstdDecompressSync(f.body) : Buffer.from(f.body);
      if (f.flags & FLAG_ZSTD) compressed++;
      download.push(body);
      credited -= body.length;
      assert.ok(credited >= 0, "Pion sends only as many expanded bytes as the client granted");
      consumed += body.length;
      if (consumed >= HUB_STREAM_WINDOW / 2) {
        send({ kind: "WIN", id: 4, flags: 0, credit: consumed });
        credited += consumed;
        consumed = 0;
      }
      if (f.flags & FLAG_FIN) return true;
    }
    return false;
  }, detail);
  const downloaded = Buffer.concat(download);
  assert.ok(downloaded.length > 320 * 1024 && compressed > 0);
  const lines = downloaded.toString().trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 16);
  assert.ok(lines.every((line) => line.status === 200 && JSON.stringify(line.body).includes(page)));

  // Recover a transfer already on disk, with no transfer token in the requesting client.
  let requestId = 30;
  const connectRequest = async (method: string, path: string, body: object, role = "admin") => {
    const id = requestId++;
    send({ id, kind: "OPEN", workspace: "w1", station: station.id, flags: FLAG_FIN,
      meta: { method, path: `/admin/api/connects/${path}`,
        headers: [["content-type", "application/json"]], credential: signMemberJwt("w1", peer, role), sse: false },
      body: Buffer.from(JSON.stringify(body)) });
    const result = await head(id);
    assert.ok(result.kind === "RES");
    await given("complete connect response " + id, () => frames.some((f) =>
      f.id === id && (f.kind === "RES" || f.kind === "DATA") && (f.flags & FLAG_FIN) !== 0), detail);
    return { status: result.meta.status, text: text(id) };
  };
  const resume = (connect: string, stage: "finish" | "abort", role = "admin") =>
    connectRequest("POST", `${connect}/hub/${stage}`, { resume: true }, role);
  const [finishing, aborting] = hubConnects;
  assert.ok(finishing && aborting);
  assert.equal((await connectRequest("PUT", aborting.connectId, { enabled: true })).status, 409);
  assert.equal((await connectRequest("DELETE", aborting.connectId, {})).status, 409);
  const inactive = await resume(finishing!.connectId, "finish");
  assert.equal(inactive.status, 409, inactive.text);
  assert.match(inactive.text, /Activate the same Hub connector/);
  aborting!.leaseHeld = true;
  const active = await resume(aborting!.connectId, "abort");
  assert.equal(active.status, 409, active.text);
  assert.match(active.text, /Stop the Hub connector/);
  const overview = await http(running.door, "/admin-api/overview");
  assert.equal(overview.status, 200, overview.text);
  for (const c of pending) {
    const shown = overview.json.connects.find((row: { id: string }) => row.id === c.id);
    assert.equal(shown?.hubTransferPending, true);
    assert.equal(shown?.enabled, false);
    assert.equal("hubTransfer" in shown, false);
    assert.ok(!overview.text.includes(c.hubTransfer.token));
  }
  finishing!.enabled = true;
  assert.equal((await resume(finishing!.connectId, "finish", "viewer")).status, 403);
  const finished = await resume(finishing!.connectId, "finish");
  assert.equal(finished.status, 200, finished.text);
  aborting!.leaseHeld = false;
  const aborted = await resume(aborting!.connectId, "abort");
  assert.equal(aborted.status, 200, aborted.text);
  const restored = (await http(running.door, "/admin-api/overview")).json.connects;
  assert.equal(restored.some((row: { id: string }) => row.id === finishing!.connectId), false);
  const resumed = restored.find((row: { id: string }) => row.id === aborting!.connectId);
  assert.equal(resumed?.enabled, true);
  assert.equal("hubTransferPending" in resumed, false);

  assert.equal((await connectRequest("PUT", aborting.connectId, { enabled: false })).status, 200);
  aborting.enabled = true;
  const duplicateEnable = await connectRequest("PUT", aborting.connectId, { enabled: true });
  assert.equal(duplicateEnable.status, 409, duplicateEnable.text);
  assert.match(duplicateEnable.text, /active Monoid Hub connector/);
  aborting.enabled = false;
  const enabled = await connectRequest("PUT", aborting.connectId, { enabled: true });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(JSON.parse(enabled.text).connects.find((row: { id: string }) => row.id === aborting.connectId)?.enabled, true);

  cloud.send(JSON.stringify({ type: "state", ...state, revocations: [{ kind: "sub", id: "user-lin", at: Math.floor(Date.now() / 1000) }] }));
  for (const id of [1]) {
    const rst = await given("authorization reset", () => frames.find((f) => f.kind === "RST" && f.id === id), detail);
    assert.ok(rst.kind === "RST" && rst.code === HUB_RESET.AUTH_REVOKED && rst.flags === FLAG_SSE_PRIO);
  }
  cloud.send(JSON.stringify({ type: "state", ...state }));
  await given("presence revocations cleared", () => (JSON.parse(readFileSync(join(station.data, "mesh", "cloud.json"), "utf8")).revocations ?? []).length === 0, detail);
  const old = signMemberJwt("w1", peer);
  open(5, "/admin/api/events?noping=1", true, old, [["stillfail-build", "0.1.2000"]]);
  const h5 = await head(5);
  assert.ok(h5.kind === "RES" && h5.meta.status === 426 && h5.flags & FLAG_FIN);
  open(6, "/admin/api/events?noping=1", true);
  const h6 = await head(6);
  assert.ok(h6.kind === "RES" && h6.meta.status === 200);
  const signer = key(99);
  const entry: Omit<Entry, "sig"> = {
    v: 1, ws: "w1", seq: 0, prev: null, at: Math.floor(Date.now() / 1000), kind: "genesis",
    body: {
      owner: "user-lin", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
      members: [{ sub: "user-lin", email: "lin@example.com", role: "owner" }],
      devices: [{ id: key(98).hex, sub: "user-lin", kind: "app", label: "Test device", sign_key: signer.id }],
      passkeys: [], stations: [{ key: station.id, name: "test" }], gateways: [],
    },
  };
  const hash = entryHash(entry as Entry);
  // Pin the owner-signed genesis as an approved enrollment does. A cloud-only hint cannot establish a root.
  writeFileSync(join(station.data, "mesh", "lock.json"), JSON.stringify({ entries: [{ ...entry, sig: signer.sigOver(hash) }] }));
  cloud.send(JSON.stringify({ type: "state", ...state, lock: { hash, seq: 0 } }));
  for (const id of [2, 6]) {
    const locked = await given("workspace lock reset", () => frames.find((f) => f.kind === "RST" && f.id === id), detail);
    assert.ok(locked.kind === "RST" && locked.code === HUB_RESET.WORKSPACE_LOCKED && locked.flags === FLAG_SSE_PRIO);
  }
  await running.stop();
});
