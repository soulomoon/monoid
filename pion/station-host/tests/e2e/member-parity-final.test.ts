// End-to-end black-box verification on the real Pion station host over real loopback iroh:
// 1. All 13 final member door HTTP routes (permissions, workspace isolation, status codes, bodies & headers).
// 2. R2 regressions: continuous `/resources` SSE, 9 MiB Git blob `/open` + `%20` filename header, `.stillfail-preset.json`
//    `/skills`, strict 200 `/transcript`, `POST /threads/:p/report` `feedback_offered` gate + signed `/v1/feedback`
//    payload, `PUT /connects/:p` cross-station `held_by` 409 dedup & single-session `bind` propagation.
// 3. `move.tool` Peer/Hub RPC between two real Pion station hosts (`station_move` with `station: "<peer>"`), including
//    waiting for real final outcome (never masking a failure with `underWay: true`) and `plan` target validation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import type { WebSocket } from "ws";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

// Generates a valid uncompressed 512x512 RGB PNG (>780 KiB, exceeding PEEK_IMAGE 256 KiB) with zero external deps.
function makeBigPng(width = 512, height = 512): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = (x + y) & 0xff;
      raw[row + 2 + x * 3] = (x * 3) & 0xff;
      raw[row + 3 + x * 3] = (y * 5) & 0xff;
    }
  }
  const idat = deflateSync(raw, { level: 0 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

async function ask(conn: Connection, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers: Record<string, string> = { ...(bytes ? { "content-type": "application/json" } : {}), ...extraHeaders };
  await writeLine(stream, { method, path: "/admin/api" + path, headers });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const raw = await reader.rest();
  const text = raw.toString("utf8");
  return {
    status: head.status as number,
    headers: (head.headers ?? {}) as Record<string, string>,
    raw,
    text,
    json: (() => { try { return JSON.parse(text); } catch { return null; } })(),
  };
}

// Opens an SSE admin stream and reads `count` complete `event: ...` frames before closing the stream.
async function readSseFrames(conn: Connection, path: string, count: number, timeoutMs = 15000): Promise<{ status: number; frames: string[] }> {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api" + path, headers: { accept: "text/event-stream" } });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const frames: string[] = [];
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (frames.length < count) {
      const rem = deadline - Date.now();
      assert.ok(rem > 0, `timed out waiting for SSE frame ${frames.length + 1}/${count}; got:\n${buf}`);
      const chunk = await Promise.race([
        stream.read(65536),
        new Promise<null>((r) => setTimeout(() => r(null), rem)),
      ]);
      if (!chunk || chunk.length === 0) break;
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        frames.push(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
        if (frames.length >= count) break;
        idx = buf.indexOf("\n\n");
      }
    }
  } finally {
    try { stream.reset(0); } catch {}
  }
  return { status: head.status as number, frames };
}

async function mcpTool(door: number, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`http://127.0.0.1:${door}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const doc = await res.json() as any;
  const text = doc?.result?.content?.[0]?.text ?? "";
  return { status: res.status, isError: doc?.result?.isError === true, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function planeWithFeedback(stateOf: (station: string) => object) {
  const sockets = new Map<WebSocket, string>();
  const feedbackPosts: Array<{ url: string; headers: Record<string, unknown>; body: any }> = [];
  const sendState = (ws: WebSocket, station: string) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf(station) }));
  };
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/v1/feedback") {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: any = null;
        try { parsed = JSON.parse(text); } catch {}
        feedbackPosts.push({ url: req.url, headers: { ...req.headers }, body: parsed });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ number: 42 }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    const station = String(req.headers["x-stillfail-station"] ?? "");
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(ws, station);
      ws.on("close", () => sockets.delete(ws));
      ws.on("error", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      sendState(ws, station);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    feedbackPosts,
    close: () => {
      for (const s of sockets.keys()) s.terminate();
      sockets.clear();
      wss.close();
      server.closeAllConnections();
      server.close();
    },
  };
}

test("final 13 member door routes + R2 regressions: SSE, 9 MiB Git blob, preset skills, feedback gate, single-session bind", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    updateChannel: "stable",
    agentEnv: { TEST_AGENT_VAR: "secret-value" },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5", "claude-sonnet-4-6"] }],
    connects: [
      {
        id: "c-home",
        enabled: true,
        kind: "slack",
        mode: "multi-session",
        requireMention: true,
        createdBy: { id: "alice@example.com", name: "Alice" },
        bind: { runtime: "claude", profile: "p" },
      },
      {
        id: "c-single",
        enabled: true,
        kind: "slack",
        mode: "single-session",
        requireMention: true,
        createdBy: { id: "alice@example.com", name: "Alice" },
        bind: { runtime: "claude", profile: "p", model: "claude-opus-5-5" },
      },
    ],
  });
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a",
    peers: [{ id: a.id, name: "a", ips: [] }],
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }],
  };
  const p = await planeWithFeedback(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const testHome = fresh("home");
  const failureAt = Date.parse("2026-12-05T12:00:30.000Z");
  writeFileSync(
    join(a.data, "stillfail.log"),
    [
      `2025-01-01T00:00:00.000Z INFO profile=p stale-outside-window path=${testHome}/old`,
      `2026-12-05T11:40:30.000Z INFO profile=p twenty-min-before path=${testHome}/earlier`,
      `2026-12-05T12:00:00.000Z INFO profile=p boot path=${testHome}/work`,
    ].join("\n") + "\n",
  );
  const station = await launch(a.data, a.app, { HOME: testHome, PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [ownerEp, memberEp, viewerEp, joinedEp] = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = (await openAdminConn(ownerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ownerEp.id(), "owner"))).conn;
    const member = (await openAdminConn(memberEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", memberEp.id(), "member"))).conn;
    const viewer = (await openAdminConn(viewerEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", viewerEp.id(), "viewer"))).conn;
    const joined = (await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "admin"))).conn;

    // 1. PUT /archiving
    assert.equal((await ask(member, "PUT", "/archiving", { days: 14, slackDays: 3, reviewed: true })).status, 403);
    assert.equal((await ask(owner, "PUT", "/archiving", { days: 400, slackDays: 3, reviewed: true })).status, 400);
    const arch = await ask(owner, "PUT", "/archiving", { days: 14, slackDays: 3, reviewed: true });
    assert.equal(arch.status, 200, arch.text);
    assert.deepEqual(arch.json?.archiving, { days: 14, slackDays: 3, reviewed: true, canEdit: true });

    // 2 & 3. PUT /connects/:p and DELETE /connects/:p (plus single-session bind propagation)
    assert.equal((await ask(joined, "PUT", "/connects/c-home", { enabled: false })).status, 404, "cross-workspace PUT 404");
    assert.equal((await ask(joined, "DELETE", "/connects/c-home")).status, 404, "cross-workspace DELETE 404");
    assert.equal((await ask(member, "PUT", "/connects/c-home", { autoStation: true })).status, 403, "member routing change 403");
    const putConn = await ask(owner, "PUT", "/connects/c-home", { enabled: false, autoStation: true });
    assert.equal(putConn.status, 200, putConn.text);
    const delConn = await ask(owner, "DELETE", "/connects/c-home");
    assert.equal(delConn.status, 200, delConn.text);
    assert.equal((await ask(owner, "DELETE", "/connects/c-home")).status, 400, "second DELETE refused 400 as Node's config edit (connects.ts save)");

    // Seed a bound single-session row for c-single and verify:
    // (a) DB write failure surfaces 500 (never silent 200) and rolls back config.json;
    // (b) retrying the exact same PUT after clearing the failure returns 200 and converges both config.json and SQLite.
    {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      db.prepare("INSERT INTO sessions(key,scope,token,connect,runtime,profile,model,workspace,ws,created_at,last_active_at) VALUES('c-single','connect','tok-single','c-single','claude','p','claude-opus-5-5',?,'w1',1000,1000)").run(fresh("single-wd"));
      db.prepare("INSERT OR REPLACE INTO bindings(connect,session_key) VALUES('c-single','c-single')").run();
      db.exec("CREATE TRIGGER fail_single_bind BEFORE UPDATE ON sessions WHEN NEW.key = 'c-single' BEGIN SELECT RAISE(ABORT, 'injected db write failure'); END;");
      db.close();
      const putFail = await ask(owner, "PUT", "/connects/c-single", { bind: { runtime: "claude", profile: "p", model: "claude-sonnet-4-6" } });
      assert.equal(putFail.status, 500, `bound-session DB write failure must return 500, got ${putFail.status}: ${putFail.text}`);
      const cfgAfterFail = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
      const singleAfterFail = cfgAfterFail.connects.find((c: any) => c.id === "c-single");
      assert.equal(singleAfterFail.bind.model, "claude-opus-5-5", "config.json must roll back on bound-session failure");

      const dbFix = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      dbFix.exec("DROP TRIGGER fail_single_bind;");
      dbFix.close();
      const putSingle = await ask(owner, "PUT", "/connects/c-single", { bind: { runtime: "claude", profile: "p", model: "claude-sonnet-4-6" } });
      assert.equal(putSingle.status, 200, putSingle.text);
      const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const row = db2.prepare("SELECT model FROM sessions WHERE key = 'c-single'").get() as { model: string };
      db2.close();
      assert.equal(row.model, "claude-sonnet-4-6", "single-session bind edit must update bound session's model");

      // (c) Override session model independently to Opus, then edit unrelated connect field (`requireMention`):
      //     session must KEEP Opus (only changed bind fields may propagate, Node `connects.ts:296-308`).
      const setOpus = await ask(owner, "POST", "/sessions/c-single/settings", { model: "claude-opus-5-5" });
      assert.equal(setOpus.status, 200, setOpus.text);
      const putUnrelated = await ask(owner, "PUT", "/connects/c-single", { requireMention: false });
      assert.equal(putUnrelated.status, 200, putUnrelated.text);
      const db3 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const rowAfter = db3.prepare("SELECT model FROM sessions WHERE key = 'c-single'").get() as { model: string };
      db3.close();
      assert.equal(rowAfter.model, "claude-opus-5-5", "unrelated connect edit must NOT overwrite session's own model");
    }

    // 4. GET /usage
    assert.equal((await ask(owner, "GET", "/usage?historyFrom=0")).status, 400);
    assert.equal((await ask(owner, "GET", "/usage?historyFrom=86400000&historyTo=0")).status, 400);
    const usage = await ask(owner, "GET", "/usage");
    assert.equal(usage.status, 200, usage.text);
    assert.ok(usage.json !== null && typeof usage.json === "object");
    const usageSse = await ask(owner, "GET", "/usage", undefined, { accept: "text/event-stream" });
    assert.equal(usageSse.status, 200);
    assert.ok(usageSse.text.startsWith("event: usage\ndata: "), usageSse.text);

    // 5. GET /resources (JSON snapshot + continuous SSE streaming >= 2 frames)
    const resSnap = await ask(owner, "GET", "/resources");
    assert.equal(resSnap.status, 200, resSnap.text);
    assert.ok(Array.isArray(resSnap.json?.groups));
    assert.ok(typeof resSnap.json?.machine?.cores === "number" && resSnap.json.machine.cores >= 1);
    const resSse = await readSseFrames(owner, "/resources", 2, 15000);
    assert.equal(resSse.status, 200);
    assert.equal(resSse.frames.length, 2, "GET /resources SSE must keep streaming beyond the first frame");
    const sseAts: number[] = [];
    for (const f of resSse.frames) {
      assert.ok(f.startsWith("event: resources\ndata: "), f);
      const parsed = JSON.parse(f.slice("event: resources\ndata: ".length));
      assert.ok(Array.isArray(parsed.groups));
      if (typeof parsed.at === "number") sseAts.push(parsed.at);
    }
    if (sseAts.length === 2) {
      assert.ok(sseAts[1] > sseAts[0], `SSE frames must have strictly newer sampling timestamps: ${JSON.stringify(sseAts)}`);
    }

    // Create a session for session-scoped routes (6..11) + DELETE /sessions/:p (13)
    const created = await ask(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "parity-session" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;
    const tid = created.json.thread.id as number;
    const ek = encodeURIComponent(skey);

    // Seed workspace files, preset skills (`.stillfail-preset.json`), real transcript, bare 9 MiB Git repo, poster & entries
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const srow = db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(skey) as { workspace: string };
    const wd = srow.workspace;
    mkdirSync(join(wd, "uploads"), { recursive: true });
    writeFileSync(join(wd, "hello.txt"), "alpha\nbeta\ngamma\n");
    writeFileSync(join(wd, "a b.txt"), "spaced file\n");
    writeFileSync(join(wd, "bin.dat"), Buffer.from([0, 1, 2, 3]));

    // Preset skill via `.stillfail-preset.json` (skills live under `<dir>/.agents/skills/<name>/SKILL.md`)
    const presetDir = fresh("preset-skills");
    mkdirSync(join(presetDir, ".agents", "skills", "my-preset-skill"), { recursive: true });
    writeFileSync(join(presetDir, ".agents", "skills", "my-preset-skill", "SKILL.md"), "---\nname: my-preset-skill\ndescription: preset skill\n---\nbody\n");
    writeFileSync(join(wd, ".stillfail-preset.json"), JSON.stringify({
      id: "preset-1",
      name: "Preset One",
      dirs: [{ path: presetDir }],
    }));

    // Real Claude transcript JSONL + runtime_sessions row
    const claudeProj = join(a.data, "homes", "p", ".claude", "projects", "fake");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(join(claudeProj, "rs-parity-1.jsonl"), "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n");
    db.prepare("UPDATE sessions SET runtime_session_id='rs-parity-1' WHERE key=?").run(skey);
    db.prepare("INSERT INTO runtime_sessions(session_key,id,profile,at,runtime) VALUES(?,'rs-parity-1','p',1000,'claude')").run(skey);

    // 9 MiB Git blob in a real BARE repo under `<data>/repos` (shared repo cache, no working-tree copy on disk!)
    const seedRepo = fresh("seed-repo");
    const bareRepo = join(a.data, "repos", "bigrepo.git");
    mkdirSync(join(a.data, "repos"), { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
    execFileSync("git", ["init", "-q"], { cwd: seedRepo, env: gitEnv });
    const bigBuf = Buffer.alloc(9 * 1024 * 1024, 0x41);
    bigBuf[0] = 0x5a; // 'Z'
    bigBuf[bigBuf.length - 1] = 0x59; // 'Y'
    writeFileSync(join(seedRepo, "big.bin"), bigBuf);
    execFileSync("git", ["add", "big.bin"], { cwd: seedRepo, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "add 9MiB blob"], { cwd: seedRepo, env: gitEnv });
    execFileSync("git", ["clone", "--bare", "-q", seedRepo, bareRepo], { env: gitEnv });

    const videoPath = join(realpathSync(join(wd, "uploads")), "clip.mp4");
    writeFileSync(videoPath, Buffer.from("fake-mp4"));
    const posterId = createHash("sha256").update(videoPath).digest("hex").slice(0, 16);
    mkdirSync(join(a.data, "thumbs"), { recursive: true });
    const jpeg = readFileSync(new URL("../../../../station/test/fixtures/thumbs/photo-small.jpg", import.meta.url));
    writeFileSync(join(a.data, "thumbs", `${posterId}.poster.jpg`), jpeg);
    db.prepare("INSERT INTO entries(thread,n,at,kind,author_kind,author,text) VALUES(?,1,1000,'message','person','alice@example.com','not a failure')").run(tid);
    db.prepare("INSERT INTO entries(thread,n,at,kind,author_kind,author,text) VALUES(?,2,?,'message','station','station','⚠️ synthetic station failure\ndetails here')").run(tid, failureAt);
    db.close();

    // 6. GET /sessions/:p/skills (must discover `.stillfail-preset.json` skill!)
    const sk = await ask(owner, "GET", `/sessions/${ek}/skills`);
    assert.equal(sk.status, 200, sk.text);
    assert.equal(sk.json?.runtime, "claude");
    assert.ok(Array.isArray(sk.json?.skills));
    assert.ok(sk.json.skills.some((s: any) => s.name === "my-preset-skill"), `preset skill missing: ${sk.text}`);
    assert.equal((await ask(joined, "GET", `/sessions/${ek}/skills`)).status, 404);

    // 7. GET /sessions/:p/transcript (strict 200!)
    const tr = await ask(owner, "GET", `/sessions/${ek}/transcript`);
    assert.equal(tr.status, 200, tr.text);
    assert.equal((await ask(joined, "GET", `/sessions/${ek}/transcript`)).status, 404);

    // 8. GET /sessions/:p/widget-state
    const wsGet = await ask(owner, "GET", `/sessions/${ek}/widget-state`);
    assert.equal(wsGet.status, 200, wsGet.text);
    assert.equal((await ask(joined, "GET", `/sessions/${ek}/widget-state`)).status, 404);

    // 9. GET /sessions/:p/peek
    const peekTxt = await ask(owner, "GET", `/sessions/${ek}/peek?path=${encodeURIComponent(join(wd, "hello.txt"))}&line=2`);
    assert.equal(peekTxt.status, 200, peekTxt.text);
    assert.equal(peekTxt.json?.kind, "text");
    assert.equal(peekTxt.json?.lines?.at, 2);
    const peekBin = await ask(owner, "GET", `/sessions/${ek}/peek?path=${encodeURIComponent(join(wd, "bin.dat"))}`);
    assert.equal(peekBin.status, 200, peekBin.text);
    assert.equal(peekBin.json?.kind, "binary");
    const peekDir = await ask(owner, "GET", `/sessions/${ek}/peek?path=${encodeURIComponent(wd)}`);
    assert.equal(peekDir.status, 200, peekDir.text);
    assert.equal(peekDir.json?.kind, "dir");

    // 9b. > 256 KiB disk PNG must return real non-empty thumbnail bytes via shell `image.thumb` (NOT 0 bytes)
    const bigPngPath = join(wd, "big.png");
    const bigPng = makeBigPng(512, 512);
    assert.ok(bigPng.length > 256 * 1024, `expected >256 KiB PNG, got ${bigPng.length}`);
    writeFileSync(bigPngPath, bigPng);
    const peekBigImg = await ask(owner, "GET", `/sessions/${ek}/peek?path=${encodeURIComponent(bigPngPath)}`);
    assert.equal(peekBigImg.status, 200, peekBigImg.text);
    assert.equal(peekBigImg.json?.kind, "image");
    assert.ok(typeof peekBigImg.json?.image?.data === "string" && Buffer.from(peekBigImg.json.image.data, "base64").length > 0, `expected non-empty thumbnail for 512x512 PNG: ${peekBigImg.text}`);

    // 10. GET /sessions/:p/open (regular file, space %20 header on 200 & 304, and 9 MiB Git blob slice!)
    const openJson = await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(join(wd, "hello.txt"))}`);
    assert.equal(openJson.status, 200, openJson.text);
    assert.equal(Buffer.from(openJson.json.bytes, "base64").toString("utf8"), "alpha\nbeta\ngamma\n");

    const openSpace = await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(join(wd, "a b.txt"))}&raw=1`);
    assert.equal(openSpace.status, 200, openSpace.text);
    assert.equal(openSpace.headers["stillfail-name"], "a%20b.txt", "filename space must be %20, not +");
    const spMtime = openSpace.headers["stillfail-mtime"];
    const openSpace304 = await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(join(wd, "a b.txt"))}&raw=1&have=${encodeURIComponent(`${spMtime}:${statSync(join(wd, "a b.txt")).size}`)}`);
    assert.equal(openSpace304.status, 304);
    assert.equal(openSpace304.headers["stillfail-name"], "a%20b.txt", "304 stillfail-name must also be %20");

    // 9 MiB Git blob in bare repo (no working-tree file on disk): 1-byte read at offset 0 and at offset 9 MiB - 1
    const gitFirst = await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(join(bareRepo, "big.bin"))}&raw=1&offset=0&length=1`);
    assert.equal(gitFirst.status, 200, gitFirst.text);
    assert.equal(gitFirst.text, "Z");
    assert.equal(gitFirst.headers["stillfail-total"], String(9 * 1024 * 1024));
    const gitLast = await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(join(bareRepo, "big.bin"))}&raw=1&offset=${9 * 1024 * 1024 - 1}&length=1`);
    assert.equal(gitLast.status, 200, gitLast.text);
    assert.equal(gitLast.text, "Y");
    assert.equal((await ask(owner, "GET", `/sessions/${ek}/open?path=${encodeURIComponent(wd)}`)).status, 400);

    // 11. GET /sessions/:p/poster
    assert.equal((await ask(owner, "GET", `/sessions/${ek}/poster?name=photo.png`)).status, 404);
    assert.equal((await ask(owner, "GET", `/sessions/${ek}/poster?name=missing.mp4`)).status, 404);
    const posterOk = await ask(owner, "GET", `/sessions/${ek}/poster?name=clip.mp4`);
    assert.equal(posterOk.status, 200, posterOk.text);
    assert.equal(posterOk.headers["content-type"], "image/jpeg");
    assert.deepEqual(posterOk.raw, jpeg);

    // 12. POST /threads/:p/report (stable channel -> signed /v1/feedback with agentEnv & scrubbed logs; beta channel -> gated 404/403)
    assert.equal((await ask(viewer, "POST", `/threads/${tid}/report`, { n: 0 })).status, 400, "read-only viewer reaches validation on stable");
    assert.equal((await ask(viewer, "POST", `/threads/${tid}/report`, { n: 1 })).status, 404, "non-failure entry 404");
    assert.equal((await ask(owner, "POST", "/threads/999999/report", { n: 1 })).status, 404);
    const repOk = await ask(viewer, "POST", `/threads/${tid}/report`, { n: 2 });
    assert.equal(repOk.status, 200, repOk.text);
    assert.deepEqual(repOk.json, { number: 42 });
    assert.equal(p.feedbackPosts.length, 1);
    const fb = p.feedbackPosts[0].body;
    assert.equal(fb.title, "synthetic station failure");
    assert.deepEqual(fb.context?.agentEnv, ["TEST_AGENT_VAR"]);
    assert.ok(typeof fb.context?.software?.station === "string");
    assert.ok(typeof fb.logs === "string" && fb.logs.includes("~/work") && fb.logs.includes("twenty-min-before") && !fb.logs.includes(testHome), `logs should include 30m window & scrub HOME: ${fb.logs}`);
    assert.ok(!fb.logs.includes("stale-outside-window"), `out-of-window log must be excluded: ${fb.logs}`);

    // Switch updateChannel to beta -> feedback_offered() returns false -> gated 404 for owner, 403 for viewer, 0 new cloud posts
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    writeFileSync(join(a.data, "config.json"), JSON.stringify({ ...cfg, updateChannel: "beta" }));
    assert.equal((await ask(viewer, "POST", `/threads/${tid}/report`, { n: 2 })).status, 403, "beta channel: read-only viewer refused 403");
    assert.equal((await ask(owner, "POST", `/threads/${tid}/report`, { n: 2 })).status, 404, "beta channel: owner gets 404");
    assert.equal(p.feedbackPosts.length, 1, "beta channel must not call /v1/feedback");

    // 13. DELETE /sessions/:p
    assert.equal((await ask(viewer, "DELETE", `/sessions/${ek}`)).status, 403, "read-only viewer refused DELETE");
    assert.equal((await ask(joined, "DELETE", `/sessions/${ek}`)).status, 404, "cross-workspace DELETE 404");
    const delSess = await ask(owner, "DELETE", `/sessions/${ek}`);
    assert.equal(delSess.status, 200, delSess.text);
    assert.deepEqual(delSess.json, { ok: true });
    assert.equal((await ask(owner, "GET", `/sessions/${ek}`)).status, 404);
  } finally {
    await Promise.all([ownerEp.close(), memberEp.close(), viewerEp.close(), joinedEp.close()]);
    await station.stop();
    p.close();
  }
});

test("2-station: move.tool real outcome & plan validation + PUT /connects/:id cross-station held_by 409 dedup", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    warmMinutes: 10,
    profiles: [
      { id: "p", name: "Account-A", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-alpha-account-A" }, models: ["claude-opus-5-5"] },
      { id: "kimi", name: "Kimi-A", runtime: "claude", home: "homes/kimi", access: { kind: "api-provider", provider: "kimi-code", login: true }, models: ["claude-opus-5-5"] },
    ],
  });
  const b = stationDir({
    language: "en",
    maxNudges: 4,
    warmMinutes: 20,
    profiles: [
      { id: "p", name: "Account-B", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-beta-account-B" }, models: ["claude-opus-5-5"] },
      { id: "kimi", name: "Kimi-B", runtime: "claude", home: "homes/kimi", access: { kind: "api-provider", provider: "kimi-code", login: true }, models: ["claude-opus-5-5"] },
    ],
    connects: [{
      id: "c-peer-slack",
      enabled: true,
      kind: "slack",
      mode: "multi-session",
      requireMention: true,
      slack: { botToken: "xoxb-shared-peer-token", appToken: "xapp-shared-peer-token" },
      createdBy: { id: "alice@example.com", name: "Alice" },
      bind: { runtime: "claude", profile: "p" },
    }],
  });
  let portA = 0, portB = 0;
  const peers = () => [
    { id: a.id, name: "alpha", ips: portA ? [`127.0.0.1:${portA}`] : [] },
    { id: b.id, name: "beta", ips: portB ? [`127.0.0.1:${portB}`] : [] },
  ];
  const p = await plane((id) => ({ workspace: "w1", workspace_name: "Home", name: id === a.id ? "alpha" : "beta", peers: peers(), grant_keys: grantKeys, joined: [], workspaces: [] }));
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ workspace: "w1", workspace_name: "Home", name: s === a ? "alpha" : "beta", station: s.id, origin: p.origin, relay_url: "", relay_urls: [], peers: [], grant_keys: grantKeys, revocations: [], joined: [] }));
  }
  const stA = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out-a"), FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const stB = await launch(b.data, b.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out-b"), FAKE_STATION: "beta", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    portA = await given("alpha mesh", () => stA.meshPort(), stA.err);
    portB = await given("beta mesh", () => stB.meshPort(), stB.err);
    await given("alpha online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, stA.err);
    await given("beta online", () => readJson(join(b.data, "run", "presence.json"))?.online === true, stB.err);
    p.push();
    const connA = (await openAdminConn(ep, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", ep.id(), "owner"))).conn;
    const connB = (await openAdminConn(ep, b.id, `127.0.0.1:${portB}`, signMemberJwt("w1", ep.id(), "owner"))).conn;
    const created = await ask(connA, "POST", "/sessions", { runtime: "claude", profile: "p", title: "caller" });
    assert.equal(created.status, 200, created.text);
    const betaChat = await ask(connB, "POST", "/sessions", { runtime: "claude", profile: "p", title: "beta-chat" });
    assert.equal(betaChat.status, 200, betaChat.text);
    const betaKey = betaChat.json.key as string;
    const kimiChat = await ask(connB, "POST", "/sessions", { runtime: "claude", profile: "kimi", title: "kimi-chat" });
    assert.equal(kimiChat.status, 200, kimiChat.text);
    const kimiKey = kimiChat.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(created.json.key as string) as { token: string }).token;
    db.close();
    const dbB0 = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
    const betaRow = dbB0.prepare("SELECT token, workspace FROM sessions WHERE key = ?").get(betaKey) as { token: string; workspace: string };
    dbB0.close();

    // 1. Forward `station_move status` to peer `beta` via `move.tool` RPC: full Node summary (all 7 modules + counts/groups) + `say` + invalid `to`
    const remoteStatus = await mcpTool(stA.door, tok, "station_move", { action: "status", station: "beta" });
    assert.equal(remoteStatus.status, 200);
    assert.equal(remoteStatus.isError, false, remoteStatus.text);
    const sum = remoteStatus.json?.summary;
    assert.ok(typeof sum?.items === "number" && sum.items > 0, `summary.items missing: ${remoteStatus.text}`);
    for (const mod of ["accounts", "chats", "connects", "repos", "jobs", "vault", "settings"]) {
      assert.ok(sum?.modules?.[mod] !== undefined, `summary.modules missing ${mod}: ${remoteStatus.text}`);
      assert.equal(typeof sum.modules[mod].here, "number", remoteStatus.text);
    }
    assert.ok(Array.isArray(sum?.cannot), remoteStatus.text);
    assert.ok(Array.isArray(sum?.wouldStop) && sum.wouldStop.length >= 1, `Kimi chat should produce wouldStop: ${remoteStatus.text}`);
    assert.ok(Array.isArray(sum?.lent), remoteStatus.text);
    assert.ok(Array.isArray(sum?.stopped), remoteStatus.text);
    assert.ok(typeof remoteStatus.json?.say === "string" && remoteStatus.json.say.length > 0, `summary must include top-level say: ${remoteStatus.text}`);
    const remoteStatusBadTo = await mcpTool(stA.door, tok, "station_move", { action: "status", station: "beta", to: "ghost-dest" });
    assert.equal(remoteStatusBadTo.isError, true, "status with unknown to must be refused");
    assert.match(remoteStatusBadTo.text, /no station ghost-dest/);

    // 2. Remote `plan` with `item` past 200-item page cap + linked-worktree `repos` (unattached cache excluded!) + `jobs` + `settings`
    const bareOrigin = fresh("origin-repo.git");
    const wtRepoCache = join(b.data, "repos", "linked-sample");
    {
      mkdirSync(bareOrigin, { recursive: true });
      execFileSync("git", ["init", "--bare", "-q"], { cwd: bareOrigin });
      const seed = fresh("seed-repo");
      mkdirSync(seed, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: seed });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: seed });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: seed });
      writeFileSync(join(seed, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: seed });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: seed });
      execFileSync("git", ["remote", "add", "origin", bareOrigin], { cwd: seed });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: seed });
      mkdirSync(join(b.data, "repos"), { recursive: true });
      execFileSync("git", ["clone", "-q", bareOrigin, wtRepoCache]);
      mkdirSync(betaRow.workspace, { recursive: true });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", join(betaRow.workspace, "linked-wt")], { cwd: wtRepoCache });
      // Also create an unattached repo in b.data/repos that MUST NOT appear in plan repos (Node repos.ts:172)
      const unattached = join(b.data, "repos", "unattached.git");
      mkdirSync(unattached, { recursive: true });
      execFileSync("git", ["init", "--bare", "-q"], { cwd: unattached });
      execFileSync("git", ["remote", "add", "origin", "https://example.com/org/unattached.git"], { cwd: unattached });

      const dbB = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
      const ins = dbB.prepare("INSERT INTO sessions(key,scope,token,connect,runtime,profile,workspace,ws,created_at,last_active_at) VALUES(?,'chat',?,'chat','claude','p',?,'w1',1000,1000)");
      for (let i = 1; i <= 206; i++) {
        const k = `z-chat-${String(i).padStart(3, "0")}`;
        ins.run(k, `tok-${k}`, join(b.data, "sessions", k));
      }
      dbB.close();
    }
    // Start a real job on betaChat via MCP `job_start` so `jobs` plan + move + back run end-to-end
    const startedJob = await mcpTool(stB.door, betaRow.token, "job_start", { name: "watch-job", command: "sleep 30" });
    assert.equal(startedJob.isError, false, `job_start on betaChat failed: ${startedJob.text}`);

    const expectedRepoId = `repo:${bareOrigin}`;
    const planRepos = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "repos" });
    assert.equal(planRepos.isError, false, `plan repos must succeed: ${planRepos.text}`);
    assert.equal(planRepos.json?.module, "repos", planRepos.text);
    assert.ok(planRepos.json?.items?.some((x: any) => x.item === expectedRepoId), planRepos.text);
    assert.ok(!planRepos.json?.items?.some((x: any) => String(x.item).includes("unattached")), `unattached cache repo must be excluded: ${planRepos.text}`);
    const moveRepo = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "repos", item: expectedRepoId });
    assert.equal(moveRepo.isError, false, moveRepo.text);
    assert.equal(moveRepo.json?.outcome?.failed, null, `repo move must succeed: ${moveRepo.text}`);
    assert.deepEqual(moveRepo.json?.outcome?.done?.[0], { module: "repos", id: expectedRepoId }, moveRepo.text);
    const backRepo = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "repos", item: expectedRepoId });
    assert.equal(backRepo.isError, false, backRepo.text);
    assert.equal(backRepo.json?.outcome?.failed, null, `repo back must succeed: ${backRepo.text}`);
    assert.deepEqual(backRepo.json?.outcome?.done?.[0], { module: "repos", id: expectedRepoId }, backRepo.text);

    // `settings` module: plan marks conflicting warmMinutes with `cannot`, non-conflicting maxNudges moves & backs cleanly
    const planSettings = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "settings" });
    assert.equal(planSettings.isError, false, `plan settings must succeed: ${planSettings.text}`);
    assert.ok(planSettings.json?.items?.some((x: any) => x.item === "setting:maxNudges" && !x.cannot), planSettings.text);
    assert.ok(planSettings.json?.items?.some((x: any) => x.item === "setting:warmMinutes" && typeof x.cannot === "string" && x.cannot.length > 0), `conflicting setting must have cannot in plan: ${planSettings.text}`);
    const moveSet = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "settings", item: "setting:maxNudges" });
    assert.equal(moveSet.isError, false, moveSet.text);
    assert.equal(moveSet.json?.outcome?.failed, null, `setting move must succeed: ${moveSet.text}`);
    assert.equal(readJson(join(a.data, "config.json"))?.maxNudges, 4, "alpha should receive maxNudges=4");
    const backSet = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "settings", item: "setting:maxNudges" });
    assert.equal(backSet.isError, false, backSet.text);
    assert.equal(backSet.json?.outcome?.failed, null, `setting back must succeed: ${backSet.text}`);
    assert.equal(readJson(join(a.data, "config.json"))?.maxNudges, undefined, "alpha should remove maxNudges after back");

    // `vault` module: plan -> move -> back
    {
      const dbB = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
      const plainItem = { ws: "w1", id: "vp-1", owner: "alice@example.com", version: 1, kind: "note", name: "test-secret", fields: { value: "s3cr3t" }, notes: "", at: 1000 };
      dbB.prepare("INSERT INTO vault_plain(ws,id,owner,version,body) VALUES('w1','vp-1','alice@example.com',1,?)").run(JSON.stringify(plainItem));
      dbB.close();
    }
    const vaultId = "vault:alice@example.com@w1";
    const planVault = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "vault" });
    assert.equal(planVault.isError, false, planVault.text);
    assert.ok(planVault.json?.items?.some((x: any) => x.item === vaultId), planVault.text);
    const moveVault = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "vault", item: vaultId });
    assert.equal(moveVault.isError, false, moveVault.text);
    assert.equal(moveVault.json?.outcome?.failed, null, `vault move must succeed: ${moveVault.text}`);
    assert.deepEqual(moveVault.json?.outcome?.done?.[0], { module: "vault", id: vaultId }, moveVault.text);
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const row = dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get();
      dbA.close();
      assert.ok(row !== undefined, "alpha must receive moved vault_plain item");
    }
    const backVault = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId });
    assert.equal(backVault.isError, false, backVault.text);
    assert.equal(backVault.json?.outcome?.failed, null, `vault back must succeed: ${backVault.text}`);
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const row = dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get();
      dbA.close();
      assert.equal(row, undefined, "alpha must remove vault_plain item after back");
    }

    // `jobs` module: (a) moving chat follows job to running on alpha; back job + back chat resumes running on beta;
    //                (b) moving job directly with `withNeeds: true` moves chat first + starts job running on alpha; back chat follows job back to running on beta!
    const jobRunningOn = (dir: string, sess: string, nm: string) => {
      const d = new DatabaseSync(join(dir, "stillfail.db"), { timeout: 5000 });
      const row = d.prepare("SELECT state FROM jobs WHERE session_key=? AND name=? AND state IN ('running','starting') ORDER BY started_at DESC LIMIT 1").get(sess, nm) as { state: string } | undefined;
      d.close();
      return row?.state === "running" || row?.state === "starting";
    };
    const expectedJobId = `${betaKey}#watch-job`;
    const planJobs = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "jobs" });
    assert.equal(planJobs.isError, false, `plan jobs must succeed: ${planJobs.text}`);
    assert.equal(planJobs.json?.module, "jobs", planJobs.text);
    assert.ok(planJobs.json?.items?.some((x: any) => x.item === expectedJobId), planJobs.text);
    assert.equal(jobRunningOn(b.data, betaKey, "watch-job"), true, "watch-job should be running on beta initially");

    const moveChatForJob = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: betaKey, withNeeds: true });
    assert.equal(moveChatForJob.isError, false, moveChatForJob.text);
    assert.equal(moveChatForJob.json?.outcome?.failed, null, `chat move for job failed: ${moveChatForJob.text}`);
    assert.ok(moveChatForJob.json?.outcome?.done?.some((x: any) => x.module === "jobs" && x.id === expectedJobId), `chat move must follow job: ${moveChatForJob.text}`);
    await given("watch-job running on alpha after chat move", () => jobRunningOn(a.data, betaKey, "watch-job"), stA.err);

    const backJob = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "jobs", item: expectedJobId });
    assert.equal(backJob.isError, false, backJob.text);
    assert.equal(backJob.json?.outcome?.failed, null, `job back must succeed: ${backJob.text}`);
    const backChatForJob = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "chats", item: betaKey });
    assert.equal(backChatForJob.isError, false, backChatForJob.text);
    assert.equal(backChatForJob.json?.outcome?.failed, null, `chat back failed: ${backChatForJob.text}`);
    await given("watch-job running on beta after back job + back chat", () => jobRunningOn(b.data, betaKey, "watch-job"), stB.err);

    // P1-1 regression: stopped job (`brief`) with `withNeeds=true` MUST NOT move chat or stop sibling `watch-job`
    const startedBrief = await mcpTool(stB.door, betaRow.token, "job_start", { name: "brief", command: "sleep 30" });
    assert.equal(startedBrief.isError, false, startedBrief.text);
    const briefJobId = startedBrief.json?.id as string;
    const stopBrief = await mcpTool(stB.door, betaRow.token, "job_stop", { id: briefJobId });
    assert.equal(stopBrief.isError, false, stopBrief.text);
    await given("brief job stopped on beta", () => !jobRunningOn(b.data, betaKey, "brief"), stB.err);
    const staleJobMove = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "jobs", item: `${betaKey}#brief`, withNeeds: true });
    assert.equal(staleJobMove.isError, false, staleJobMove.text);
    assert.deepEqual(staleJobMove.json?.outcome?.done, [], `stale job must NOT move chat: ${staleJobMove.text}`);
    assert.deepEqual(staleJobMove.json?.outcome?.failed?.item, { module: "jobs", id: `${betaKey}#brief` }, staleJobMove.text);
    assert.equal(jobRunningOn(b.data, betaKey, "watch-job"), true, "sibling watch-job must remain running on beta");

    // P1-3 regression: chat with vault_grants dependency (a) refused without withNeeds when vault not on alpha,
    // (b) auto-moves vault + chat when withNeeds=true, (c) pre-moved vault allows chat plan without `cannot`!
    {
      const dbB = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
      const grantBody = JSON.stringify({ id: "vg-1", ws: "w1", session: betaKey, request: { owner: "alice@example.com", kind: "plain" } });
      dbB.prepare("INSERT INTO vault_grants(id,ws,session,body) VALUES('vg-1','w1',?,?)").run(betaKey, grantBody);
      dbB.close();
    }
    const planChatWithVault = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", item: betaKey });
    assert.equal(planChatWithVault.isError, false, planChatWithVault.text);
    assert.equal(planChatWithVault.json?.item?.cannot, undefined, `chat with vault need must not have obsolete cannot: ${planChatWithVault.text}`);
    const moveChatNoNeedsVault = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: betaKey, withNeeds: false });
    assert.equal(moveChatNoNeedsVault.isError, false, moveChatNoNeedsVault.text);
    assert.ok(moveChatNoNeedsVault.json?.outcome?.failed !== null, `chat move without withNeeds must refuse when vault not on alpha: ${moveChatNoNeedsVault.text}`);

    // Direct job move with withNeeds=true (auto-moves vault + chat first, then starts job on alpha!)
    const moveJobWithNeeds = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "jobs", item: expectedJobId, withNeeds: true });
    assert.equal(moveJobWithNeeds.isError, false, moveJobWithNeeds.text);
    assert.equal(moveJobWithNeeds.json?.outcome?.failed, null, `direct job move withNeeds failed: ${moveJobWithNeeds.text}`);
    assert.ok(moveJobWithNeeds.json?.outcome?.done?.some((x: any) => x.module === "vault" && x.id === vaultId), `withNeeds must auto-move vault: ${moveJobWithNeeds.text}`);
    assert.ok(moveJobWithNeeds.json?.outcome?.done?.some((x: any) => x.module === "chats" && x.id === betaKey), moveJobWithNeeds.text);
    assert.ok(moveJobWithNeeds.json?.outcome?.done?.some((x: any) => x.module === "jobs" && x.id === expectedJobId), moveJobWithNeeds.text);
    await given("watch-job running on alpha after direct job withNeeds move", () => jobRunningOn(a.data, betaKey, "watch-job"), stA.err);

    // R9 P1 regression: back(vault) while dependent chat + running job are on alpha:
    // (a) withNeeds=false -> refused (done=[], refused=[vault]), alpha retains vault_plain + chat + running job!
    const backVaultNoNeeds = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId, withNeeds: false });
    assert.equal(backVaultNoNeeds.isError, false, backVaultNoNeeds.text);
    assert.equal(backVaultNoNeeds.json?.outcome?.failed, null, backVaultNoNeeds.text);
    assert.deepEqual(backVaultNoNeeds.json?.outcome?.done, [], `back(vault, withNeeds=false) must not move anything: ${backVaultNoNeeds.text}`);
    assert.ok(backVaultNoNeeds.json?.outcome?.refused?.some((r: any) => r.item?.module === "vault" && r.item?.id === vaultId), `back(vault, withNeeds=false) must refuse vault: ${backVaultNoNeeds.text}`);
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      assert.ok(dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get() !== undefined, "alpha must keep vault_plain when back(vault, withNeeds=false) is refused");
      dbA.close();
      assert.equal(jobRunningOn(a.data, betaKey, "watch-job"), true, "alpha must keep watch-job running");
    }
    // (b) withNeeds=true -> brings dependent chat (and its following job) back FIRST, then vault!
    const backVaultWithNeeds = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId, withNeeds: true });
    assert.equal(backVaultWithNeeds.isError, false, backVaultWithNeeds.text);
    assert.equal(backVaultWithNeeds.json?.outcome?.failed, null, backVaultWithNeeds.text);
    assert.deepEqual(backVaultWithNeeds.json?.outcome?.refused, [], backVaultWithNeeds.text);
    const doneBackV = (backVaultWithNeeds.json?.outcome?.done ?? []) as Array<{ module: string; id: string }>;
    const idxChat = doneBackV.findIndex((x) => x.module === "chats" && x.id === betaKey);
    const idxVault = doneBackV.findIndex((x) => x.module === "vault" && x.id === vaultId);
    assert.ok(idxChat >= 0 && idxVault > idxChat, `back(vault, withNeeds=true) must return chat before vault: ${backVaultWithNeeds.text}`);
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      assert.equal(dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get(), undefined, "alpha must remove vault_plain after back(vault, withNeeds=true)");
      dbA.close();
    }
    await given("watch-job running on beta after back(vault, withNeeds=true)", () => jobRunningOn(b.data, betaKey, "watch-job"), stB.err);

    // R10 regressions (dual-chat sharing one vault):
    // (a) P2: first dependent chat fails to return -> second independent chat STILL returns, vault stays on alpha!
    // (b) P1: mid-turn `stop` during back(vault, withNeeds=true) stops before subsequent items & keeps vault on alpha!
    const betaChat2 = await ask(connB, "POST", "/sessions", { runtime: "claude", profile: "p", title: "beta-chat-2" });
    assert.equal(betaChat2.status, 200, betaChat2.text);
    const betaKey2 = betaChat2.json.key as string;
    const [firstKey, secondKey] = [betaKey, betaKey2].sort();
    {
      const dbB = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
      const grantBody2 = JSON.stringify({ id: "vg-2", ws: "w1", session: betaKey2, request: { owner: "alice@example.com", kind: "plain" } });
      dbB.prepare("INSERT INTO vault_grants(id,ws,session,body) VALUES('vg-2','w1',?,?)").run(betaKey2, grantBody2);
      const row1 = dbB.prepare("SELECT workspace FROM sessions WHERE key=?").get(firstKey) as { workspace: string };
      dbB.close();
      mkdirSync(row1.workspace, { recursive: true });
      const pad = "x".repeat(8192);
      for (let i = 0; i < 200; i++) writeFileSync(join(row1.workspace, `f-${i}.txt`), `payload-${i}-${pad}`);
    }
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: firstKey, withNeeds: true })).json?.outcome?.failed, null);
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: secondKey, withNeeds: true })).json?.outcome?.failed, null);
    // (a) Make `firstKey` fail on alpha by attaching a second dummy session to its thread
    let dummyThreadId = 0;
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const tr = dbA.prepare("SELECT thread FROM thread_sessions WHERE session=? LIMIT 1").get(firstKey) as { thread: number };
      dummyThreadId = tr.thread;
      dbA.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'dummy-extra','chat',1000)").run(dummyThreadId);
      dbA.close();
    }
    const backDualPartial = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId, withNeeds: true });
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      dbA.prepare("DELETE FROM thread_sessions WHERE thread=? AND session='dummy-extra'").run(dummyThreadId);
      assert.ok(dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get() !== undefined, "alpha must keep vault when first dependent chat failed");
      dbA.close();
    }
    assert.equal(backDualPartial.isError, false, backDualPartial.text);
    assert.ok(backDualPartial.json?.outcome?.done?.some((x: any) => x.module === "chats" && x.id === secondKey), `independent second chat must still return: ${backDualPartial.text}`);
    assert.ok(!backDualPartial.json?.outcome?.done?.some((x: any) => x.module === "vault"), `vault must NOT be returned when first chat failed: ${backDualPartial.text}`);
    assert.ok(backDualPartial.json?.outcome?.failures?.some((f: any) => f.item?.id === firstKey), `first chat failure must be reported: ${backDualPartial.text}`);
    assert.ok(backDualPartial.json?.outcome?.refused?.some((r: any) => r.item?.module === "vault" && r.item?.id === vaultId), `vault must be refused: ${backDualPartial.text}`);

    // (b) Move secondKey back to alpha, then trigger `stop` mid-turn during back(vault, withNeeds=true)
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: secondKey, withNeeds: true })).json?.outcome?.failed, null);
    const turnFileB = join(b.data, "move", "turn.json");
    const backStopPromise = mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId, withNeeds: true });
    await given("beta turn.json active", () => {
      const t = readJson(turnFileB);
      return t?.how === "back";
    }, stB.err);
    const stopRes = await mcpTool(stA.door, tok, "station_move", { action: "stop", station: "beta" });
    const backStopped = await backStopPromise;
    assert.equal(stopRes.isError, false, stopRes.text);
    assert.equal(stopRes.json?.stopping, true, stopRes.text);
    assert.equal(backStopped.isError, false, backStopped.text);
    assert.ok(!backStopped.json?.outcome?.done?.some((x: any) => x.module === "vault"), `stopped back(vault) must NOT remove vault: ${backStopped.text}`);
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      assert.ok(dbA.prepare("SELECT id FROM vault_plain WHERE ws='w1' AND id='vp-1'").get() !== undefined, "alpha must still hold vault_plain after stop");
      dbA.close();
    }
    // Finish bringing remaining items back cleanly for subsequent steps
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId, withNeeds: true })).json?.outcome?.failed, null);
    await given("watch-job running on beta after clean dual-chat vault back", () => jobRunningOn(b.data, betaKey, "watch-job"), stB.err);
    {
      const dbB = new DatabaseSync(join(b.data, "stillfail.db"), { timeout: 5000 });
      const row1 = dbB.prepare("SELECT workspace FROM sessions WHERE key=?").get(firstKey) as { workspace: string } | undefined;
      dbB.close();
      if (row1?.workspace) {
        for (let i = 0; i < 200; i++) rmSync(join(row1.workspace, `f-${i}.txt`), { force: true });
      }
    }

    // P1-2 regression: follow-job failure on target station MUST be reported in `failed` + `failures` (chat stays in `done`)
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      dbA.exec("CREATE TRIGGER reject_watch_job BEFORE INSERT ON jobs WHEN NEW.name='watch-job' BEGIN SELECT RAISE(ABORT, 'blocked-by-test'); END");
      dbA.close();
    }
    const moveChatFollowFail = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: betaKey, withNeeds: true });
    {
      const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      dbA.exec("DROP TRIGGER IF EXISTS reject_watch_job");
      dbA.close();
    }
    assert.equal(moveChatFollowFail.isError, false, moveChatFollowFail.text);
    assert.ok(moveChatFollowFail.json?.outcome?.done?.some((x: any) => x.module === "chats" && x.id === betaKey), `moved chat must stay in done: ${moveChatFollowFail.text}`);
    assert.deepEqual(moveChatFollowFail.json?.outcome?.failed?.item, { module: "jobs", id: expectedJobId }, `follow-job failure must appear in failed: ${moveChatFollowFail.text}`);
    assert.ok(moveChatFollowFail.json?.outcome?.failures?.length >= 1, `follow-job failure must appear in failures: ${moveChatFollowFail.text}`);
    assert.match(String(moveChatFollowFail.json?.say ?? ""), /^Moved to alpha \(2\): .*Failed \(1\): jobs .*blocked-by-test/, moveChatFollowFail.text);
    // Bring chat and vault back cleanly for subsequent steps
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "chats", item: betaKey })).json?.outcome?.failed, null);
    assert.equal((await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "vault", item: vaultId })).json?.outcome?.failed, null);

    const planPage1 = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "chats", limit: 200 });
    assert.equal(planPage1.isError, false, planPage1.text);
    assert.equal(planPage1.json?.items?.length, 200, planPage1.text);
    assert.ok(typeof planPage1.json?.more === "string" && planPage1.json.more.length > 0, planPage1.text);
    const plan206 = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "chats", item: "z-chat-206" });
    assert.equal(plan206.isError, false, `item past 200 must be found: ${plan206.text}`);
    assert.equal(plan206.json?.item?.module, "chats", plan206.text);
    assert.equal(plan206.json?.item?.item, "z-chat-206", plan206.text);

    const planOne = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", item: betaKey });
    assert.equal(planOne.isError, false, planOne.text);
    assert.equal(planOne.json?.item?.module, "chats", planOne.text);
    assert.equal(planOne.json?.item?.item, betaKey, planOne.text);
    const planAccts = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "accounts" });
    assert.equal(planAccts.isError, false, planAccts.text);
    assert.equal(planAccts.json?.module, "accounts", planAccts.text);
    const shareableAcctId = (planAccts.json.items.find((x: any) => x.label === "Account-B")?.item ?? "") as string;
    const kimiAcctId = (planAccts.json.items.find((x: any) => x.label === "Kimi-B")?.item ?? "") as string;
    assert.ok(shareableAcctId !== "" && kimiAcctId === `own:kimi@${b.id}`, `expected both Account-B and Kimi-B: ${planAccts.text}`);

    // 3a. Same-name non-shareable Kimi account (both alpha=Kimi-A and beta=Kimi-B have id="kimi") `plan -> move -> back`
    //     using the exact original plan ID + dependent chat stopped & resumed + exact original ID "kimi" restored on beta!
    const moveKimi = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "accounts", item: kimiAcctId });
    assert.equal(moveKimi.isError, false, moveKimi.text);
    assert.equal(moveKimi.json?.outcome?.failed, null, `kimi move must succeed: ${moveKimi.text}`);
    assert.deepEqual(moveKimi.json?.outcome?.done?.[0], { module: "accounts", id: kimiAcctId }, moveKimi.text);
    assert.ok(moveKimi.json?.outcome?.stopped?.some((s: any) => s.item?.id === kimiKey && s.waitsFor?.id === kimiAcctId), `dependent kimiChat must be stopped: ${moveKimi.text}`);
    {
      const cfgA = readJson(join(a.data, "config.json"));
      const cfgB = readJson(join(b.data, "config.json"));
      assert.ok(cfgA?.profiles?.some((x: any) => x.id === "kimi" && x.name === "Kimi-A"), `alpha must keep Kimi-A: ${JSON.stringify(cfgA?.profiles)}`);
      assert.ok(cfgA?.profiles?.some((x: any) => x.id === "kimi-2" && x.name === "Kimi-B"), `alpha must hold Kimi-B as kimi-2: ${JSON.stringify(cfgA?.profiles)}`);
      assert.ok(!cfgB?.profiles?.some((x: any) => x.id === "kimi"), `beta must not hold kimi after move: ${JSON.stringify(cfgB?.profiles)}`);
    }
    const backKimi = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "accounts", item: kimiAcctId });
    assert.equal(backKimi.isError, false, backKimi.text);
    assert.equal(backKimi.json?.outcome?.failed, null, `kimi back with original plan ID must succeed: ${backKimi.text}`);
    assert.deepEqual(backKimi.json?.outcome?.done?.[0], { module: "accounts", id: kimiAcctId }, backKimi.text);
    assert.ok(backKimi.json?.outcome?.resumed?.some((r: any) => r.module === "chats" && r.id === kimiKey), `dependent kimiChat must resume on back: ${backKimi.text}`);
    {
      const cfgA = readJson(join(a.data, "config.json"));
      const cfgB = readJson(join(b.data, "config.json"));
      assert.ok(cfgA?.profiles?.some((x: any) => x.id === "kimi" && x.name === "Kimi-A") && !cfgA?.profiles?.some((x: any) => x.id === "kimi-2"), `alpha must keep only Kimi-A after back: ${JSON.stringify(cfgA?.profiles)}`);
      assert.ok(cfgB?.profiles?.some((x: any) => x.id === "kimi" && x.name === "Kimi-B") && !cfgB?.profiles?.some((x: any) => x.id === "kimi-2"), `beta must restore Kimi-B under exact original id="kimi": ${JSON.stringify(cfgB?.profiles)}`);
    }

    // 3b. Shareable Account-B `plan -> move -> back` asserting BOTH stations' exact final state!
    const realAcctId = shareableAcctId;
    const moveAcct = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "accounts", item: realAcctId });
    assert.equal(moveAcct.isError, false, moveAcct.text);
    assert.ok(moveAcct.json?.outcome?.counts !== undefined, `missing outcome.counts: ${moveAcct.text}`);
    assert.ok(Array.isArray(moveAcct.json?.outcome?.failures), `missing outcome.failures: ${moveAcct.text}`);
    assert.ok(Array.isArray(moveAcct.json?.outcome?.returned), `missing outcome.returned: ${moveAcct.text}`);
    assert.ok(Array.isArray(moveAcct.json?.outcome?.lent), `missing outcome.lent: ${moveAcct.text}`);
    assert.deepEqual(moveAcct.json?.outcome?.done?.[0], { module: "accounts", id: realAcctId }, moveAcct.text);
    // After moving Account-B to alpha: alpha hosts BOTH Account-A (`p`) and Account-B (`p-2`); beta borrows Account-B.
    {
      const cfgA = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
      const cfgB = JSON.parse(readFileSync(join(b.data, "config.json"), "utf8"));
      assert.ok(cfgA.profiles.some((x: any) => x.id === "p" && x.access?.key === "sk-ant-alpha-account-A" && !x.share?.borrowed), `alpha lost A: ${JSON.stringify(cfgA.profiles)}`);
      assert.ok(cfgA.profiles.some((x: any) => x.id !== "p" && x.access?.key === "sk-ant-beta-account-B" && !x.share?.borrowed), `alpha missing hosted B: ${JSON.stringify(cfgA.profiles)}`);
      assert.ok(cfgB.profiles.some((x: any) => x.id === "p" && x.share?.borrowed === true && x.share?.host === a.id), `beta should borrow B from alpha: ${JSON.stringify(cfgB.profiles)}`);
    }
    const backAcct = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "accounts", item: realAcctId });
    assert.equal(backAcct.isError, false, backAcct.text);
    assert.equal(backAcct.json?.outcome?.failed, null, `account back must succeed: ${backAcct.text}`);
    assert.deepEqual(backAcct.json?.outcome?.done?.[0], { module: "accounts", id: realAcctId }, backAcct.text);
    // After moving Account-B BACK to beta: alpha keeps ONLY Account-A + Kimi-A (temp `p-2` removed!), beta exclusively owns Account-B and Kimi-B!
    await given("alpha removes temp p-2 and beta exclusively owns Account-B and Kimi-B", () => {
      const cfgA = readJson(join(a.data, "config.json"));
      const cfgB = readJson(join(b.data, "config.json"));
      const aOk = cfgA?.profiles?.length === 2 && cfgA.profiles.some((x: any) => x.id === "p" && x.access?.key === "sk-ant-alpha-account-A" && !x.share) && cfgA.profiles.some((x: any) => x.id === "kimi" && x.name === "Kimi-A" && !x.share);
      const bOk = cfgB?.profiles?.length === 2 && cfgB.profiles.some((x: any) => x.id === "p" && x.access?.key === "sk-ant-beta-account-B" && !x.share) && cfgB.profiles.some((x: any) => x.id === "kimi" && x.name === "Kimi-B" && !x.share);
      return aOk && bOk;
    }, () => `alpha=${readFileSync(join(a.data, "config.json"), "utf8")} beta=${readFileSync(join(b.data, "config.json"), "utf8")}`);

    const planConns = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta", to: "alpha", module: "connects" });
    assert.equal(planConns.isError, false, planConns.text);
    assert.ok(Array.isArray(planConns.json?.items) && planConns.json.items.length >= 1, planConns.text);
    const realConnId = planConns.json.items[0].item as string;
    const moveConn = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "connects", item: realConnId });
    assert.equal(moveConn.isError, false, moveConn.text);
    assert.equal(moveConn.json?.outcome?.failed, null, `connect move must succeed: ${moveConn.text}`);
    assert.deepEqual(moveConn.json?.outcome?.done?.[0], { module: "connects", id: realConnId }, moveConn.text);
    const backConn = await mcpTool(stA.door, tok, "station_move", { action: "back", station: "beta", to: "alpha", module: "connects", item: realConnId });
    assert.equal(backConn.isError, false, backConn.text);
    assert.equal(backConn.json?.outcome?.failed, null, `connect back must succeed: ${backConn.text}`);
    assert.deepEqual(backConn.json?.outcome?.done?.[0], { module: "connects", id: realConnId }, backConn.text);

    // 4. Remote `move` must wait for real final outcome (`failed.item` is `{ module, id }` object!) + concurrent `status` stays responsive off-front
    const [remoteFailMove, concurrentStatus] = await Promise.all([
      mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", module: "chats", item: "nonexistent-chat" }),
      mcpTool(stA.door, tok, "station_move", { action: "status", station: "beta" }),
    ]);
    assert.equal(concurrentStatus.isError, false, concurrentStatus.text);
    assert.equal(remoteFailMove.status, 200);
    assert.equal(remoteFailMove.isError, false, remoteFailMove.text);
    assert.equal(remoteFailMove.json?.underWay, undefined, `must wait for final outcome, not underWay: ${remoteFailMove.text}`);
    assert.ok(remoteFailMove.json?.outcome !== undefined, `missing outcome: ${remoteFailMove.text}`);
    assert.deepEqual(remoteFailMove.json.outcome.done, []);
    assert.deepEqual(remoteFailMove.json.outcome.failed?.item, { module: "chats", id: "nonexistent-chat" }, `failed.item must be {module, id}: ${remoteFailMove.text}`);

    // 5. Remote `plan` without `to` must be refused with Node's exact message
    const remotePlanNoTo = await mcpTool(stA.door, tok, "station_move", { action: "plan", station: "beta" });
    assert.equal(remotePlanNoTo.isError, true);
    assert.match(remotePlanNoTo.text, /to: name the other station/);

    // 6. Remote `all: true` refused with Node's exact card-confirmation refusal
    const remoteAll = await mcpTool(stA.door, tok, "station_move", { action: "move", station: "beta", to: "alpha", all: true });
    assert.equal(remoteAll.isError, true);
    assert.match(remoteAll.text, /confirmed on a card in a chat on that station/);

    // 7. Unknown station refused
    const unknownSt = await mcpTool(stA.door, tok, "station_move", { action: "status", station: "ghost-station" });
    assert.equal(unknownSt.isError, true);
    assert.match(unknownSt.text, /no station ghost-station/);

    // 8. PUT /connects/:id creating a new connect with a botToken already held by peer `beta` -> 409 heldElsewhere
    const dupConn = await ask(connA, "PUT", "/connects/c-dup-slack", {
      kind: "slack",
      mode: "multi-session",
      requireMention: true,
      slack: { botToken: "xoxb-shared-peer-token", appToken: "xapp-shared-peer-token" },
      bind: { runtime: "claude", profile: "p" },
    });
    assert.equal(dupConn.status, 409, `expected 409 heldElsewhere, got ${dupConn.status}: ${dupConn.text}`);

    // 9. R11 P1-1: member door MUST NOT hijack POST /connects/drain or POST /connects/takeover
    const drainRes = await ask(connA, "POST", "/connects/drain", { to: b.id });
    assert.equal(drainRes.status, 200, `POST /connects/drain must not 404: ${drainRes.text}`);
    assert.ok(Array.isArray(drainRes.json?.moved) && Array.isArray(drainRes.json?.failed), drainRes.text);
    const takeoverRes = await ask(connA, "POST", "/connects/takeover", {});
    assert.equal(takeoverRes.status, 400, `POST /connects/takeover {} must 400, not 404: ${takeoverRes.text}`);
    assert.match(String(takeoverRes.json?.error ?? ""), /origin|id/i, takeoverRes.text);

    // 10. R11 P1-2: member PUT/DELETE /connects/:id MUST honor connect_busy (409 + preserve config.json)
    const rawConnId = realConnId.split("@")[0]!;
    const movingDirB = join(b.data, "replica", "connects-moving");
    mkdirSync(movingDirB, { recursive: true });
    const movingFileB = join(movingDirB, `${createHash("sha256").update(rawConnId).digest("hex").slice(0, 32)}.json`);
    writeFileSync(movingFileB, JSON.stringify({ id: rawConnId, to: a.id, ws: "w1", localsTo: b.id, transferId: "tx-r11-busy", epoch: 99 }));
    try {
      const busyPut = await ask(connB, "PUT", `/connects/${encodeURIComponent(rawConnId)}`, { enabled: false });
      assert.equal(busyPut.status, 409, `member PUT while moving must 409: ${busyPut.text}`);
      const busyDel = await ask(connB, "DELETE", `/connects/${encodeURIComponent(rawConnId)}`);
      assert.equal(busyDel.status, 409, `member DELETE while moving must 409: ${busyDel.text}`);
      const cfgAfterBusy = readJson(join(b.data, "config.json"));
      assert.ok(cfgAfterBusy?.connects?.some((c: any) => c.id === rawConnId), `connect ${rawConnId} must remain in config.json after 409`);
    } finally {
      rmSync(movingFileB, { force: true });
    }

    // 11. R12 P1: after draining `rawConnId` from beta to alpha, recreating the same ID on beta with fresh credentials
    //     MUST return 409 naming alpha (`connect_claimed_elsewhere`) and keep config counts (alpha=1, beta=0).
    const drainB = await ask(connB, "POST", "/connects/drain", { to: a.id });
    assert.equal(drainB.status, 200, `POST /connects/drain on beta must succeed: ${drainB.text}`);
    assert.deepEqual(drainB.json?.moved, [rawConnId], drainB.text);
    assert.deepEqual(drainB.json?.failed, [], drainB.text);
    assert.equal((readJson(join(a.data, "config.json"))?.connects ?? []).length, 1);
    assert.equal((readJson(join(b.data, "config.json"))?.connects ?? []).length, 0);
    const recreateClaimed = await ask(connB, "PUT", `/connects/${encodeURIComponent(rawConnId)}`, {
      kind: "slack",
      mode: "multi-session",
      requireMention: true,
      slack: { botToken: "xoxb-brand-new-r12-token", appToken: "xapp-brand-new-r12-token" },
      bind: { runtime: "claude", profile: "p" },
    });
    assert.equal(recreateClaimed.status, 409, `recreating drained connect ID on origin station must 409: ${recreateClaimed.text}`);
    assert.match(String(recreateClaimed.json?.error ?? ""), /alpha/, recreateClaimed.text);
    assert.equal((readJson(join(a.data, "config.json"))?.connects ?? []).length, 1);
    assert.equal((readJson(join(b.data, "config.json"))?.connects ?? []).length, 0);
  } finally {
    await ep.close();
    await stA.stop();
    await stB.stop();
  }
});
