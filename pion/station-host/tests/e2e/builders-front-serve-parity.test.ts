// Real-binary `stillfail-pion` subprocess parity suite:
// - builders-front.test.ts:325-530: live iroh connect/accept/route/openBi handoff, control-socket EOF part
//   redistribution, same-key rebind closing live connections, fixed_port rebind, and giveUp (incl. 1e20/2e20).
// - reader-serve.test.ts:376-910: full `--serve` golden matrix with persisted `stillfail.db` verification and
//   strict `assert.deepStrictEqual` against `station/test/fixtures/reader-serve/golden.json`.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createZstdDecompress } from "node:zlib";
import {
  GOLDEN_PATH,
  JsonLineProc,
  PIPE_END,
  PIPE_FAILED,
  PIPE_MOST,
  RUNTIME_KINDS,
  RawFrontClient,
  be32,
  decodeFramedResponse,
  encodeFrames,
  encodeStreamHead,
  initFullServeDb,
  readFramedStream,
  resolvePionReader,
  type FramedResp,
} from "./builders-front-serve-helpers.ts";

// ── 1. Live `builders-front.test.ts:325-530` over two real `stillfail-pion --builder mesh` processes ──

test("subprocess(builders-front): live iroh connect/accept/route/openBi handoff, EOF part redistribution, rebind, fixed_port rebind, and giveUp", {
  timeout: 25_000,
  skip: process.platform === "win32" && "Unix domain socket test",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-front-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sockA = join(root, "front-a.sock");
  const sockB = join(root, "front-b.sock");
  const fA = new JsonLineProc(bin, ["--builder", "mesh", "--socket", sockA, "--shell-dir", join(root, "shell-a")]);
  const fB = new JsonLineProc(bin, ["--builder", "mesh", "--socket", sockB, "--shell-dir", join(root, "shell-b")]);
  t.after(async () => { await fA.close(); await fB.close(); });
  assert.equal((await fA.next((m) => m.listening === sockA)).listening, sockA);
  assert.equal((await fB.next((m) => m.listening === sockB)).listening, sockB);

  const keyA = "11".repeat(32);
  const keyB = "22".repeat(32);
  const ALPN_MAIN = Buffer.from("stillfail/w18/main").toString("hex");
  const ALPN_EXTRA = Buffer.from("stillfail/w18/extra").toString("hex");
  const addrOf = (ok: { id: string; sockets: string[] }) => ({
    id: ok.id,
    ips: ok.sockets.filter((s) => /^\d/.test(s)).map((s) => s.replace(/^0\.0\.0\.0/, "127.0.0.1")),
  });
  let sSeq = 0;
  const openClient = (sock: string) => RawFrontClient.open(sock, join(root, `st-${++sSeq}.sock`));
  const bindOpts = (alpns: string[], extra: Record<string, unknown> = {}) => ({
    alpns, relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0", ...extra,
  });

  const dialer = await openClient(sockB);
  t.after(() => dialer.close());
  const dialerOk = await dialer.ask("bind", { streams: dialer.streamsPath, key: keyB, options: bindOpts([ALPN_MAIN]) });

  // 1. Live iroh connect/accept/route/openBi handoff
  const ep1 = await openClient(sockA);
  const ep2 = await openClient(sockA);
  t.after(async () => { await ep1.close(); await ep2.close(); });
  const ep1Ok = await ep1.ask("bind", { streams: ep1.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN]) });
  const ep2Ok = await ep2.ask("bind", { streams: ep2.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN, ALPN_EXTRA]) });
  assert.equal(ep2Ok.id, ep1Ok.id);
  assert.deepEqual(ep2Ok.sockets, ep1Ok.sockets);

  const routedSock = join(root, "routed.sock");
  let resolveRouted!: (b: Buffer) => void;
  const routedGot = new Promise<Buffer>((r) => (resolveRouted = r));
  const routeServer = createServer((c) => {
    const parts: Buffer[] = [];
    c.on("data", (b: Buffer) => { parts.push(b); const all = Buffer.concat(parts); if (all.includes("/w7-routed")) resolveRouted(all); });
  });
  await new Promise<void>((r) => routeServer.listen(routedSock, r));
  try {
    await ep2.ask("route", { alpn: ALPN_EXTRA, front: [routedSock], routes: ["GET /w7-routed"] });
    const accepting = ep2.ask("accept");
    const outConn = await dialer.ask("connect", { alpn: ALPN_EXTRA, addr: addrOf(ep2Ok) });
    const inConn = await accepting;
    assert.equal(inConn.remote, dialerOk.id);
    assert.equal(inConn.alpn, ALPN_EXTRA);

    const openAndSend = async (client: RawFrontClient, connId: number, payload: Buffer) => {
      const opened = await client.ask("openBi", { conn: connId });
      const s = await client.waitHand(connId, opened.stream);
      s.write(encodeFrames(payload));
      return s;
    };
    const s0 = await openAndSend(dialer, outConn.conn, Buffer.from("s0"));
    const recv0 = await ep2.nextIncoming(inConn.conn, 0);
    assert.equal(recv0.kind, 2);
    assert.equal((await readFramedStream(recv0.sock!, recv0.initial)).toString("utf8"), "s0");

    const s1 = await openAndSend(dialer, outConn.conn, Buffer.from(`${JSON.stringify({ method: "GET", path: "/w7-routed" })}\n`));
    await routedGot;
    const recv1Skip = await ep2.nextIncoming(inConn.conn, 1);
    assert.equal(recv1Skip.kind, 3);

    const s2 = await openAndSend(dialer, outConn.conn, Buffer.from("s2"));
    const recv2 = await ep2.nextIncoming(inConn.conn, 2);
    assert.equal(recv2.kind, 2);
    assert.equal((await readFramedStream(recv2.sock!, recv2.initial)).toString("utf8"), "s2");
    s0.destroy(); s1.destroy(); s2.destroy();

    const stS = await openAndSend(ep2, inConn.conn, Buffer.from("from-station"));
    const peerRecv = await dialer.nextIncoming(outConn.conn, 0);
    assert.equal(peerRecv.kind, 2);
    assert.equal((await readFramedStream(peerRecv.sock!, peerRecv.initial)).toString("utf8"), "from-station");
    stS.destroy();

    const outClosedP = dialer.ask("conn.closed", { conn: outConn.conn });
    await ep2.ask("close");
    await outClosedP;
    await ep1.ask("close");
  } finally {
    await new Promise<void>((r) => routeServer.close(() => r()));
  }

  // 2. Control-socket EOF `part` redistribution
  const holder = await openClient(sockA);
  const rawA = await openClient(sockA);
  t.after(async () => { await holder.close(); await rawA.close(); });
  const holderOk = await holder.ask("bind", { streams: holder.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN]) });
  assert.equal((await rawA.ask("bind", { streams: "/nonexistent/raw-a.sock", key: keyA, options: bindOpts([ALPN_MAIN]) })).id, holderOk.id);

  const rawAccP = rawA.ask("accept");
  const ownedByA = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(holderOk) });
  assert.ok(typeof (await rawAccP).conn === "number");
  const ownedClosedP = dialer.ask("conn.closed", { conn: ownedByA.conn });
  const unclaimedOnA = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(holderOk) });
  const holderAccP = holder.ask("accept");
  rawA.ctl.destroy();
  await ownedClosedP;
  const redistributed = await holderAccP;
  assert.equal(redistributed.remote, dialerOk.id);
  const redClosedP = holder.ask("conn.closed", { conn: redistributed.conn });
  await dialer.ask("conn.close", { conn: unclaimedOnA.conn, code: 0, reason: "" });
  await redClosedP;

  // 3. Same-key different-identity rebind (`dscp: 10`) closes live conn
  const oldAccP = holder.ask("accept");
  const oldConn = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(holderOk) });
  assert.equal((await oldAccP).remote, dialerOk.id);
  const oldClosedP = dialer.ask("conn.closed", { conn: oldConn.conn });
  const rebind1 = await openClient(sockA);
  t.after(() => rebind1.close());
  const rebind1Ok = await rebind1.ask("bind", { streams: rebind1.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN], { dscp: 10 }) });
  assert.equal(rebind1Ok.id, holderOk.id);
  assert.notEqual(rebind1Ok.sockets.join(), holderOk.sockets.join());
  assert.equal(fA.proc.exitCode, null);
  await oldClosedP;
  const rbAccP = rebind1.ask("accept");
  const rbDial = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(rebind1Ok) });
  assert.equal((await rbAccP).remote, dialerOk.id);
  await dialer.ask("conn.close", { conn: rbDial.conn, code: 0, reason: "" });
  await holder.ask("close");

  // 4. `fixed_port` rebind (`dscp: 10 -> 20` on same fixed UDP port)
  const udpRes = createSocket("udp4");
  await new Promise<void>((r) => udpRes.bind(0, "127.0.0.1", r));
  const fixedAddr = `127.0.0.1:${udpRes.address().port}`;
  await new Promise<void>((r) => udpRes.close(r));

  const fixed1 = await openClient(sockA);
  const fixed2 = await openClient(sockA);
  t.after(async () => { await fixed1.close(); await fixed2.close(); });
  const fixed1Ok = await fixed1.ask("bind", { streams: fixed1.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN], { bindAddr: fixedAddr, dscp: 10 }) });
  assert.ok(fixed1Ok.sockets.includes(fixedAddr));
  const f1AccP = fixed1.ask("accept");
  const f1Dial = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(fixed1Ok) });
  assert.equal((await f1AccP).remote, dialerOk.id);
  const f1ClosedP = dialer.ask("conn.closed", { conn: f1Dial.conn });

  const fixed2Ok = await fixed2.ask("bind", { streams: fixed2.streamsPath, key: keyA, options: bindOpts([ALPN_MAIN], { bindAddr: fixedAddr, dscp: 20 }) });
  assert.equal(fixed2Ok.id, fixed1Ok.id);
  assert.ok(fixed2Ok.sockets.includes(fixedAddr));
  assert.equal(fA.proc.exitCode, null);
  await f1ClosedP;
  const f2AccP = fixed2.ask("accept");
  const f2Dial = await dialer.ask("connect", { alpn: ALPN_MAIN, addr: addrOf(fixed2Ok) });
  assert.equal((await f2AccP).remote, dialerOk.id);
  await dialer.ask("conn.close", { conn: f2Dial.conn, code: 0, reason: "" });

  // 5. `giveUp` on in-flight connect + `1e20`/`2e20` non-safe-integer parity
  const nowhere = createSocket("udp4");
  await new Promise<void>((r) => nowhere.bind(0, "127.0.0.1", r));
  const nowhereAddr = `127.0.0.1:${nowhere.address().port}`;
  const strangerId = (generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(-32).toString("hex");
  try {
    let connectAskId = 0;
    const connectP = fixed2.ask("connect", { alpn: ALPN_MAIN, addr: { id: strangerId, ips: [nowhereAddr] } }, (n) => { connectAskId = n; });
    assert.ok(connectAskId > 0);
    const rejected = assert.rejects(connectP, /cancel/i);
    await fixed2.ask("giveUp", { of: connectAskId });
    await rejected;
    assert.ok(Array.isArray(await fixed2.ask("relayStatus")));

    const bigCtl = createConnection(sockA);
    await new Promise<void>((res, rej) => bigCtl.once("connect", res).once("error", rej));
    try {
      const bigLines: string[] = [];
      let bigBuf = "";
      const waiters: Array<() => void> = [];
      bigCtl.on("data", (c: Buffer) => {
        bigBuf += c.toString("utf8");
        for (let at = bigBuf.indexOf("\n"); at >= 0; at = bigBuf.indexOf("\n")) { bigLines.push(bigBuf.slice(0, at)); bigBuf = bigBuf.slice(at + 1); }
        while (waiters.length > 0) waiters.shift()!();
      });
      bigCtl.write(
        `{"id":1e20,"op":"route","front":[],"routes":[],"alpn":null}\n{"id":2e20,"op":"connect","alpn":${JSON.stringify(ALPN_MAIN)},"addr":{"id":${JSON.stringify(strangerId)},"ips":[${JSON.stringify(nowhereAddr)}]}}\n{"id":2,"op":"giveUp","of":200000000000000000000}\n`,
      );
      while (bigLines.length < 3) await new Promise<void>((r) => waiters.push(r));
      assert.ok(bigLines.some((l) => l.includes("100000000000000000000")));
      const cancelLine = bigLines.find((l) => l.includes("200000000000000000000"));
      assert.ok(cancelLine);
      assert.match(String(JSON.parse(cancelLine).error ?? ""), /cancel/i);
    } finally { bigCtl.destroy(); }
  } finally { await new Promise<void>((r) => nowhere.close(r)); }

  await fixed2.ask("close");
  await fixed1.ask("close");
  await rebind1.ask("close");
  await dialer.ask("close");
  assert.equal(await fA.close(), 0);
  assert.equal(await fB.close(), 0);
});

// ── 2. Full `reader-serve.test.ts:376-910` `--serve` golden matrix with strict `golden.json` `deepStrictEqual` ──

test("subprocess(reader-serve): full --serve golden matrix matches station/test/fixtures/reader-serve/golden.json", {
  timeout: 25_000,
  skip: process.platform === "win32" && "Unix domain socket test",
}, async (t) => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "sf-serve-golden-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dbPath = join(root, "stillfail.db");
  const builtFrom = Date.now();
  const db = initFullServeDb(dbPath);
  let thread = 0, hiddenThread = 0, wentThread = 0, slackThread = 0, cardThread = 0, agentN = 13, loneOptN = 14, cardN = 1;
  try {
    const now = builtFrom;
    for (let k = 0; k < 5; k++) {
      db.prepare("INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES (?,'chat',?,'claude','cc','/w',?,1,?,NULL)").run(`s${k}`, `s${k}`, `s${k}`, 1000 + k);
      const tid = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at, home) VALUES ('chat','CHAT',?,?,NULL,?,?)").run(`c${k}`, `Chat ${k}`, now, `s${k}`).lastInsertRowid);
      db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?,?,'chat',?)").run(tid, `s${k}`, now);
      db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at) VALUES (?,1,'message',?,'person','Alice@Example.com',?,?)").run(tid, `${k + 1}.000001`, `hello ${k} ${"word ".repeat(35)}`, 100 + k);
    }
    db.prepare("INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('elsewhere','chat','elsewhere','claude','cc','/w','e',1,1,'other')").run();
    hiddenThread = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('chat','CHAT','ce','Elsewhere',NULL,?)").run(now).lastInsertRowid);
    db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?,'elsewhere','chat',?)").run(hiddenThread, now);

    db.prepare("INSERT INTO sessions(key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('gone','chat','gone','claude','cc','/w','g',1,1,'handed:ws')").run();
    wentThread = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('chat','CHAT','cg','Gone',NULL,?)").run(now).lastInsertRowid);
    db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?,'gone','chat',?)").run(wentThread, now);
    db.prepare("INSERT INTO handed_over(session, station, ws, thread, there, at) VALUES ('gone','stC','ws',?,9,1)").run(wentThread);

    thread = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('chat','CHAT','main','Main Chat',NULL,?)").run(now).lastInsertRowid);
    for (let i = 0; i < 12; i++) {
      db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at) VALUES (?,?,'message',?,'person','Alice@Example.com',?,?)").run(thread, i + 1, `${10 + i}.000001`, `msg ${i} ${"payload ".repeat(20)}`, (i + 1) * 10);
    }
    db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at, agent_identity) VALUES (?,?,'message','99.000001','agent','s0','agent asks',999,?)").run(thread, agentN, JSON.stringify({ runtime: "claude", model: null, effort: null }));
    db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at, card, options) VALUES (?,?,'message','100.000001','person','Alice@Example.com','legacy opt',1000,NULL,?)").run(thread, loneOptN, '{"items":["bad\\ud800opt"]}');

    slackThread = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('slack','C1','1.0','Slack',NULL,?)").run(now).lastInsertRowid);
    cardThread = Number(db.prepare("INSERT INTO threads(surface, channel, thread_ts, title, created_by, created_at) VALUES ('chat','CHAT','card','Card Chat',NULL,?)").run(now).lastInsertRowid);
    db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at, card) VALUES (?,?,'message','5.000001','agent','s0','choose',50,?)").run(cardThread, cardN, JSON.stringify({ type: "options", options: [{ label: "CloseIt", action: "close" }, { label: "ReplyIt" }] }));
  } finally { db.close(); }
  const builtTo = Date.now();
  const unstamped = (v: unknown): unknown =>
    typeof v === "number" && v >= builtFrom && v <= builtTo ? "<built>"
    : Array.isArray(v) ? v.map(unstamped)
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unstamped(x)]))
    : v;

  const ccOut = spawnSync(bin, ["--builder", "cc-index", "--db", dbPath], {
    input: '{"session":"s0"}\n{"session":"s0","name":true}\n{"session":"s0","latest":true}\n',
    timeout: 10_000,
  });
  assert.equal(ccOut.status, 0);

  const sock = join(root, "serve-golden.sock");
  const proc = new JsonLineProc(bin, ["--data", root, "--sep", "/", "--serve", sock], { ...process.env, HOME: root });
  t.after(() => proc.close());
  assert.equal((await proc.next((m) => typeof m.listening === "string")).listening, sock);

  const DEFAULT_SET = {
    lastKnown: "SELECT MAX(n) AS n FROM (SELECT MAX(n) AS n FROM reads WHERE thread = ?1 UNION ALL SELECT MAX(n) FROM deliveries WHERE thread = ?1)",
    words: {
      en: { updateApp: "Please update", badN: "bad n", postOnlyStillfail: "stillfail only", emptyMessage: "empty message", renameOnlyStillfail: "rename stillfail only", nothingWaiting: "nothing waiting", updateClientForOption: "update client for option", movedThere: "moved there" },
      zh: { updateApp: "请更新", badN: "无效 n", postOnlyStillfail: "仅限站内对话", emptyMessage: "空消息", renameOnlyStillfail: "仅限站内改名", nothingWaiting: "无等待项", updateClientForOption: "请更新客户端", movedThere: "已迁走" },
    },
    oldestCore: 5000, countedFrom: 1000, movedFromBuild: 9000, build: "0.1.9500", runtimes: [...RUNTIME_KINDS], pending: [],
  };
  const BASE_VIEWER = { email: "Alice@Example.com", name: "Alice", workspace: "ws", role: "owner", home: true };
  const BASE_HEADERS = { "stillfail-build": "0.1.9500", "stillfail-runtimes": RUNTIME_KINDS.join(","), "accept-encoding": "zstd", "stillfail-lang": "en" };

  const sendRaw = (bytes: Buffer, endAfterWrite = false) =>
    new Promise<Buffer>((res, rej) => {
      const s = createConnection(sock);
      const chunks: Buffer[] = [];
      s.on("data", (c: Buffer) => chunks.push(c));
      s.on("end", () => res(Buffer.concat(chunks)));
      s.on("error", rej);
      s.on("connect", () => { if (endAfterWrite) s.end(bytes); else s.write(bytes); });
    });
  const openRequest = (connId: number, head: Record<string, unknown>, body = "") => {
    const wire = Buffer.concat([encodeStreamHead(connId), encodeFrames(Buffer.from(`${JSON.stringify(head)}\n${body}`, "utf8"))]);
    let resolveWritten!: () => void;
    const written = new Promise<void>((r) => (resolveWritten = r));
    const response = new Promise<Buffer>((res, rej) => {
      const s = createConnection(sock);
      const chunks: Buffer[] = [];
      s.on("data", (c: Buffer) => chunks.push(c));
      s.on("end", () => res(Buffer.concat(chunks)));
      s.on("error", rej);
      s.on("connect", () => s.write(wire, () => resolveWritten()));
    }).then(decodeFramedResponse);
    return { written, response };
  };
  const request = (connId: number, head: Record<string, unknown>, body = "") => openRequest(connId, head, body).response;
  const openStream = (connId: number, head: Record<string, unknown>) => {
    const s = createConnection(sock);
    s.on("connect", () => s.write(Buffer.concat([encodeStreamHead(connId), encodeFrames(Buffer.from(`${JSON.stringify(head)}\n`, "utf8"))])));
    return s;
  };

  proc.send({ set: DEFAULT_SET, wall: 1750000000000 });
  proc.send({ names: [["Alice@Example.com", "Alice"]] });
  proc.send({ viewer: { conn: 20, viewer: BASE_VIEWER, moved: false, floor: null }, wall: 1750000005000 });
  const syncBarrier = async () => { assert.equal((await request(20, { method: "GET", path: "/admin/api/jobs/none", headers: BASE_HEADERS }))!.head.status, 404); };
  let fenceConn = 1000;
  const flushStdin = async () => {
    const cid = fenceConn++;
    proc.send({ viewer: { conn: cid, viewer: BASE_VIEWER, moved: false, floor: null } });
    assert.equal((await request(cid, { method: "GET", path: "/admin/api/sessions/__stdin_fence__", headers: { "stillfail-lang": "en", "stillfail-runtimes": RUNTIME_KINDS.join(",") } }))!.head.status, 404);
    assert.deepEqual(await proc.next((m) => m.build?.conn === cid), { build: { conn: cid, build: null } });
  };

  // 1. Malformed frames -> silent close (0 bytes)
  assert.equal((await sendRaw(Buffer.concat([encodeStreamHead(1), be32(PIPE_MOST + 1)]))).length, 0);
  assert.equal((await sendRaw(Buffer.concat([encodeStreamHead(1), be32(PIPE_FAILED)]))).length, 0);
  assert.equal((await sendRaw(encodeStreamHead(1).subarray(0, 10), true)).length, 0);
  assert.equal((await sendRaw(Buffer.concat([encodeStreamHead(1), encodeFrames(Buffer.from("no-newline-here"))]))).length, 0);
  assert.equal((await sendRaw(Buffer.concat([encodeStreamHead(1), encodeFrames(Buffer.from("{bad-json\n"))]))).length, 0);

  // 2. Viewer grant + single-shot viewer: null revocation
  proc.send({ viewer: { conn: 10, viewer: BASE_VIEWER, moved: false, floor: null } });
  assert.equal((await request(10, { method: "GET", path: "/admin/api/sessions", headers: BASE_HEADERS }))!.head.status, 200);
  assert.deepEqual((await proc.next((m) => m.build?.conn === 10)).build, { conn: 10, build: 9500 });
  proc.send({ viewer: { conn: 10, viewer: null } });
  await flushStdin();

  // 3. Viewer wait -> 426 floor gating vs 200, moved without floor, unmoved chain floor
  const waitFloor = openRequest(11, { method: "GET", path: "/admin/api/sessions", headers: { ...BASE_HEADERS, "stillfail-build": "0.1.9199" } });
  await waitFloor.written;
  await syncBarrier();
  proc.send({ viewer: { conn: 11, viewer: BASE_VIEWER, moved: true, floor: 9200 }, wall: 1750000001000 });
  const floor426 = (await waitFloor.response)!;
  assert.equal(floor426.head.status, 426);
  assert.deepEqual(JSON.parse(floor426.text), { error: "Please update", update: true });
  assert.equal((await request(11, { method: "GET", path: "/admin/api/sessions", headers: { ...BASE_HEADERS, "stillfail-build": "0.1.9200" } }))!.head.status, 200);
  const buildMsg = await proc.next((m) => m.build !== undefined && m.build.conn === 11);
  assert.deepEqual(buildMsg.build, { conn: 11, build: 9200 });
  proc.send({ viewer: { conn: 12, viewer: BASE_VIEWER, moved: true } });
  assert.equal((await request(12, { method: "GET", path: "/admin/api/sessions", headers: { ...BASE_HEADERS, "stillfail-build": "0.1.8999" } }))!.head.status, 426);
  proc.send({ viewer: { conn: 13, viewer: BASE_VIEWER, moved: false, floor: 9300 } });
  assert.equal((await request(13, { method: "GET", path: "/admin/api/sessions", headers: { ...BASE_HEADERS, "stillfail-build": "0.1.9299" } }))!.head.status, 426);
  assert.equal((await request(13, { method: "GET", path: "/admin/api/sessions", headers: { ...BASE_HEADERS, "stillfail-build": "0.1.9300" } }))!.head.status, 200);
  assert.deepEqual((await proc.next((m) => m.build !== undefined && m.build.conn === 13)).build, { conn: 13, build: 9300 });

  // 4. Local reads, zstd <512 vs >=512, changed, batch, unseen 404, went 409
  proc.send({ viewer: { conn: 20, viewer: BASE_VIEWER, moved: false, floor: null }, wall: 1750000005000 });
  await flushStdin();
  const smallRead = (await request(20, { method: "GET", path: "/admin/api/jobs/none", headers: BASE_HEADERS }))!;
  const bigRead = (await request(20, { method: "GET", path: `/admin/api/threads/${thread}/entries`, headers: BASE_HEADERS }))!;
  const changedSessions = (await request(20, { method: "POST", path: "/admin/api/changed/sessions", headers: BASE_HEADERS }, JSON.stringify({ held: { s0: "stale" } })))!;
  const batchOk = (await request(20, { method: "POST", path: "/admin/api/batch", headers: BASE_HEADERS }, JSON.stringify({ gets: [`/threads/${thread}`, "/sessions/s0", "/chats"] })))!;
  const unseenRead = (await request(20, { method: "GET", path: `/admin/api/threads/${hiddenThread}`, headers: BASE_HEADERS }))!;
  const wentWrite = (await request(20, { method: "PUT", path: `/admin/api/threads/${wentThread}/read`, headers: BASE_HEADERS }, JSON.stringify({ n: 1 })))!;

  // 5. Refused pending fallback vs direct 404
  proc.send({ set: { ...DEFAULT_SET, pending: ["no job "] } });
  await flushStdin();
  const pendingFbP = request(20, { method: "GET", path: "/admin/api/jobs/missing-job", headers: BASE_HEADERS });
  const fbMsg = await proc.next((m) => typeof m.fallback === "number" && m.head?.path === "/admin/api/jobs/missing-job");
  proc.send({ answered: fbMsg.fallback, status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ fromFallback: true }) });
  const pendingFbRes = (await pendingFbP)!;
  proc.send({ set: DEFAULT_SET });
  await flushStdin();
  const direct404 = (await request(20, { method: "GET", path: "/admin/api/jobs/missing-job", headers: BASE_HEADERS }))!;

  // 6. Interleaved zstd fallback + dual zstd SSE relay broadcast + write-failure stop
  const rSock1 = openStream(20, { method: "GET", path: "/admin/api/events?shared=1&tag=r1", headers: BASE_HEADERS });
  const rSock2 = openStream(20, { method: "GET", path: "/admin/api/events?shared=1&tag=r2", headers: BASE_HEADERS });
  t.after(() => { rSock1.destroy(); rSock2.destroy(); });
  const fbIntP = request(20, { method: "GET", path: "/admin/api/chats", headers: { ...BASE_HEADERS, "stillfail-runtimes": "claude" } });
  const [relReq1, relReq2, fbInterleavedReq] = await Promise.all([
    proc.next((m) => typeof m.fallback === "number" && m.stream === true && m.head?.path === "/admin/api/events?shared=1&tag=r1"),
    proc.next((m) => typeof m.fallback === "number" && m.stream === true && m.head?.path === "/admin/api/events?shared=1&tag=r2"),
    proc.next((m) => typeof m.fallback === "number" && m.stream !== true && m.head?.path === "/admin/api/chats"),
  ]);
  const attachRelay = (s: Socket) => {
    let raw = Buffer.alloc(0), head: any = null, seen = "";
    const waiters: Array<() => void> = [];
    const wake = () => { for (const w of waiters.splice(0)) w(); };
    const z = createZstdDecompress();
    z.on("data", (d: Buffer) => { seen += d.toString("utf8"); wake(); });
    s.on("data", (c: Buffer) => {
      raw = Buffer.concat([raw, c]);
      while (raw.length >= 4) {
        const n = raw.readUInt32BE(0);
        if (n === PIPE_END) { raw = raw.subarray(4); wake(); break; }
        if (raw.length < 4 + n) break;
        const frame = raw.subarray(4, 4 + n);
        raw = raw.subarray(4 + n);
        if (head === null) { const nl = frame.indexOf(0x0a); head = JSON.parse(frame.subarray(0, nl).toString("utf8")); if (nl + 1 < frame.length) z.write(frame.subarray(nl + 1), wake); else wake(); }
        else z.write(frame, wake);
      }
    });
    return { waitFor: async (sub: string) => { while (!seen.includes(sub)) await new Promise<void>((r) => waiters.push(r)); return { head, seen }; }, close: () => s.destroy() };
  };
  const rr1 = attachRelay(rSock1), rr2 = attachRelay(rSock2);
  proc.send({ answered: fbInterleavedReq.fallback, status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ fallbackPayload: "x".repeat(600) }) });
  const fbInterleavedRes = (await fbIntP)!;
  proc.send({ answered: relReq1.fallback, status: 200, headers: { "content-type": "text/event-stream" } });
  proc.send({ answered: relReq2.fallback, status: 200, headers: { "content-type": "text/event-stream" } });
  proc.send({ pieces: "event: ping\ndata: broadcast-1\n\n", to: [relReq1.fallback, relReq2.fallback] });
  const got1 = await rr1.waitFor("broadcast-1"), got2 = await rr2.waitFor("broadcast-1");
  proc.send({ done: relReq1.fallback });
  rr2.close();
  let stopped = false;
  const stopP = proc.next((m) => m.stop === relReq2.fallback).then(() => { stopped = true; });
  for (let i = 0; i < 64 && !stopped; i++) { proc.send({ chunk: relReq2.fallback, text: `event: push\ndata: ${"z".repeat(4096)}-${i}\n\n` }); await syncBarrier(); }
  await stopP;
  rr1.close();

  // 7. Marks, titles (80 emoji, lone surrogate 400, Slack 400), synthetic wall clock
  const emoji85 = `  ${"😀".repeat(85)} `;
  const sessTitle = (await request(20, { method: "POST", path: "/admin/api/sessions/s0/title", headers: BASE_HEADERS }, JSON.stringify({ title: emoji85 })))!;
  const threadTitle = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/title`, headers: BASE_HEADERS }, JSON.stringify({ title: emoji85 })))!;
  const loneSurrogateTitle = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/title`, headers: BASE_HEADERS }, '{"title":"bad\\ud800title"}'))!;
  const slackTitleErr = (await request(20, { method: "PUT", path: `/admin/api/threads/${slackThread}/title`, headers: BASE_HEADERS }, JSON.stringify({ title: "nope" })))!;
  const readMark = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/read`, headers: BASE_HEADERS }, JSON.stringify({ n: 5 })))!;
  const mutedMark = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/muted`, headers: BASE_HEADERS }, JSON.stringify({ muted: true })))!;
  const pinMark = (await request(20, { method: "PUT", path: "/admin/api/sessions/s0/pin", headers: BASE_HEADERS }))!;
  const dismissMark = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/dismissed`, headers: BASE_HEADERS }, JSON.stringify({ n: agentN })))!;
  const dismissLoneOpt = (await request(20, { method: "PUT", path: `/admin/api/threads/${thread}/dismissed`, headers: BASE_HEADERS }, JSON.stringify({ n: loneOptN })))!;

  // 8. Write + claim + said + card close 409
  const cardClose409 = (await request(20, { method: "POST", path: `/admin/api/threads/${cardThread}/messages`, headers: BASE_HEADERS }, JSON.stringify({ text: "CloseIt", quotes: [{ author: "s0", text: "choose", ts: "5.000001" }] })))!;
  const sayP = request(20, { method: "POST", path: `/admin/api/threads/${cardThread}/messages`, headers: { ...BASE_HEADERS, "idempotency-key": "k-card-1" } }, JSON.stringify({ text: "  ReplyIt  ", client: "desktop 0.1.9500\u0007", quotes: [{ author: "s0", text: "choose", ts: "5.000001", role: "agent" }] }));
  const claimMsg = await proc.next((m) => typeof m.claim === "number");
  proc.send({ claimed: claimMsg.claim, ts: "1750000010.000001" });
  const sayRes = (await sayP)!;
  const saidMsg = await proc.next((m) => m.said !== undefined && m.of === claimMsg.claim);
  await flushStdin();
  const extraStdout = proc.drain();
  assert.equal(await proc.close(), 0);

  // Inspect persisted DB state (muted_chats lowercased, synthetic wall >= 1750000005000, card read advanced, title intact)
  const emoji80 = "😀".repeat(80);
  const checkDb = new DatabaseSync(dbPath, { open: true });
  try {
    const mutedRows = checkDb.prepare("SELECT viewer FROM muted_chats WHERE thread = ?").all(thread) as {
      viewer: string;
    }[];
    assert.deepStrictEqual(
      mutedRows.map((r) => r.viewer),
      ["alice@example.com"],
      "muted_chats must store lowercased email",
    );
    const readRow = checkDb
      .prepare("SELECT n, at FROM reads WHERE viewer = ? AND thread = ?")
      .get("Alice@Example.com", thread) as { n: number; at: number };
    assert.equal(readRow.n, 5);
    assert.ok(readRow.at >= 1750000005000, "reads.at must reflect synthetic wall clock");

    const cardRead = checkDb
      .prepare("SELECT n FROM reads WHERE viewer = ? AND thread = ?")
      .get("Alice@Example.com", cardThread) as { n: number };
    assert.equal(cardRead.n, cardN);

    const sessRow = checkDb.prepare("SELECT title FROM sessions WHERE key = 's0'").get() as { title: string };
    assert.equal(sessRow.title, emoji80);
    const threadRow = checkDb.prepare("SELECT title FROM threads WHERE id = ?").get(thread) as { title: string };
    assert.equal(threadRow.title, emoji80, "lone surrogate write must leave DB title unchanged");

    const dismissedRows = checkDb
      .prepare("SELECT n FROM dismissed WHERE thread = ? ORDER BY n")
      .all(thread) as { n: number }[];
    assert.deepStrictEqual(
      dismissedRows.map((r) => r.n),
      [agentN],
      "dismiss on legacy lone-surrogate options must not insert into dismissed table",
    );
  } finally {
    checkDb.close();
  }

  // Full golden snapshot deepStrictEqual against `station/test/fixtures/reader-serve/golden.json`
  const respSnap = (r: FramedResp) => ({ head: r.head, headKeys: r.headKeys, headerKeys: r.headerKeys, body: JSON.parse(r.text) });
  const normFb = (m: any) => ({ conn: m.conn, head: m.head, body: m.body, stream: m.stream });
  const normExtra = extraStdout.map((msg) => {
    if (!Array.isArray(msg?.changes)) return msg;
    return {
      ...msg,
      changes: msg.changes.map((c: any) => {
        if (c?.type === "pins" && typeof c.at === "number") {
          assert.ok(c.at >= 1750000005000, "pins change at must reflect synthetic wall clock");
          return { ...c, at: "<wall>" };
        }
        return c;
      }),
    };
  });
  const actual = {
    smallRead: respSnap(smallRead), bigRead: respSnap(bigRead), changedSessions: respSnap(changedSessions),
    batchOk: respSnap(batchOk), unseenRead: respSnap(unseenRead), wentWrite: respSnap(wentWrite),
    pendingFbRes: respSnap(pendingFbRes), direct404: respSnap(direct404), fbInterleavedRes: respSnap(fbInterleavedRes),
    relay1: { head: got1.head, headKeys: Object.keys(got1.head), seen: got1.seen },
    relay2: { head: got2.head, headKeys: Object.keys(got2.head), seen: got2.seen },
    sessTitle: respSnap(sessTitle), threadTitle: respSnap(threadTitle), loneSurrogateTitle: respSnap(loneSurrogateTitle),
    slackTitleErr: respSnap(slackTitleErr), readMark: respSnap(readMark), mutedMark: respSnap(mutedMark),
    pinMark: respSnap(pinMark), dismissMark: respSnap(dismissMark), dismissLoneOpt: respSnap(dismissLoneOpt),
    cardClose409: respSnap(cardClose409), sayRes: respSnap(sayRes),
    protocol: {
      buildMsg, fbMsg: normFb(fbMsg), fbInterleavedReq: normFb(fbInterleavedReq),
      relReq1: normFb(relReq1), relReq2: normFb(relReq2),
      claimMsg: { path: claimMsg.path, key: claimMsg.key, lang: claimMsg.lang, conn: claimMsg.conn },
      saidMsg: { said: saidMsg.said, answer: saidMsg.answer },
      extraStdout: normExtra,
    },
  };
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(unstamped(actual))), golden);
});
