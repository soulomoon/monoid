// Two compiled hosts share a control plane and describe each other over local
// iroh. Only the QUIC response carries the other station's build number.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installFixtureClaude, readFixturePrompts } from "./claude_fixture.mjs";

const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const binary = process.argv[2];

async function until(check) {
  const deadline = Date.now() + 12000;
  let reason;
  do {
    try { return await check(); } catch (e) { reason = e; }
    await delay(40);
  } while (Date.now() < deadline);
  throw reason;
}

test("peers serve chats, skills, search, load and queued tasks over QUIC", async () => {
  const root = await mkdtemp(join(tmpdir(), "n3-peer-"));
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/stations/hub/token") {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        hub_url: "ws://127.0.0.1:" + server.address().port + "/hub",
        token: "peer-test-hub", expires_at: Math.floor(Date.now() / 1000) + 1200, workspaces: ["team"],
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const sockets = new WebSocketServer({ server });
  const live = new Set();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const sampleHome = join(root, "home");
    await mkdir(sampleHome);
    await writeFile(join(sampleHome, "reference.txt"), "Peer Search Marker\n");
    const fakeBin = join(root, "bin");
    await installFixtureClaude(fakeBin);
    const peers = [];
    for (const [name, build] of [["alpha", "41"], ["beta", "42"]]) {
      const dir = join(root, name);
      const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
      await writeFile(join(dir, "BUILD"), build);
      await mkdir(join(dir, "agent"), { recursive: true });
      await writeFile(join(dir, "agent/PROJECTS.jsonl"), '{"name":"Fixture Project","updatedAt":1}\n');
      await mkdir(join(dir, "homes/local"), { recursive: true });
      await writeFile(join(dir, "homes/local/.credentials.json"), "{}");
      // (it says the model a chat below asks by name, as one is begun only where a login runs it: pool.ts)
      const profiles = [{ id: "local", runtime: "claude", home: "homes/local", models: ["claude-sonnet-4-5"] }];
      if (name === "beta") {
        profiles.push({ id: "colab", access: { kind: "service", service: "colab" }, home: "homes/colab" });
        await mkdir(join(dir, "homes/colab"), { recursive: true });
        await writeFile(join(dir, "homes/colab/colab-auth.json"), "{}");
        await mkdir(join(dir, "agent/skills/peer-contract"), { recursive: true });
        await writeFile(join(dir, "agent/skills/peer-contract/SKILL.md"), "---\nname: peer-contract\ndescription: Peer test\n---\nSample peer skill\n");
        await writeFile(join(dir, "agent/skills/peer-contract/reference.md"), "Sample reference file\n");
      }
      // (task CPU slots: two on alpha, three on beta, which its own queue's tests and the placements below count; a
      // screen beta alone says it has)
      const scheduling = name === "beta" ? { taskCpuSlots: 3, hasScreen: true } : { taskCpuSlots: 2 };
      await writeFile(join(dir, "config.json"), JSON.stringify({ profiles, acceptAutoChats: name === "beta", language: "en", maxNudges: 0, scheduling }));
      peers.push({ id, name, ips: [], dir });
    }
    const rows = () => peers.filter((p) => p.ips.length > 0).map(({ id, name, ips }) => ({ id, name, ips }));
    const place = (peer) => ({ workspace: "team", workspace_name: "Team", name: peer.name, peers: rows(), relay_urls: [], relay_url: "", revocations: [], grant_keys: null });
    const presence = new Map();
    const pushPeers = () => {
      for (const peer of peers) {
        const ws = presence.get(peer.id);
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "state", ...place(peer) }));
      }
    };
    const hubLinks = new Map();
    const hubState = new Map();
    const hubAsks = new Map();
    let hubAsked = 0;
    sockets.on("connection", (ws, req) => {
      if (req.url === "/hub") {
        let station;
        ws.on("message", (raw, binaryFrame) => {
          if (binaryFrame) return;
          const frame = JSON.parse(String(raw));
          if (frame.type === "hello") {
            station = frame.station;
            hubLinks.set(station, ws);
            ws.send(JSON.stringify({ type: "welcome", protocol: 1, hubId: "fixture", station, epoch: frame.epoch, caps: ["streams-v1"] }));
          } else if (frame.type === "ping") {
            ws.send(JSON.stringify({ type: "pong", id: frame.id }));
          } else if (frame.type === "state.put" && frame.kind === "describe") {
            hubState.set(station, frame.value);
          } else if (frame.type === "ask" && frame.request.method === "describe") {
            const target = hubLinks.get(frame.to);
            if (!target || target.readyState !== 1) {
              ws.send(JSON.stringify({ type: "ask.err", id: frame.id, code: "offline", error: "station offline" }));
              return;
            }
            const id = `peer-${++hubAsked}`;
            hubAsks.set(id, { ws, id: frame.id });
            target.send(JSON.stringify({ type: "ask.in", id, workspace: frame.workspace, from: station, request: frame.request }));
          } else if (frame.type === "reply" && hubAsks.has(frame.id)) {
            const pending = hubAsks.get(frame.id);
            hubAsks.delete(frame.id);
            pending.ws.send(JSON.stringify({ type: "ask.ok", id: pending.id, result: frame.result }));
          }
        });
        ws.on("close", () => { if (hubLinks.get(station) === ws) hubLinks.delete(station); });
        ws.send(JSON.stringify({ type: "challenge", nonce: "station-peer-fixture" }));
        return;
      }
      const peer = peers.find((p) => p.id === req.headers["x-stillfail-station"]);
      if (!peer) return ws.close();
      presence.set(peer.id, ws);
      ws.on("close", () => { if (presence.get(peer.id) === ws) presence.delete(peer.id); });
      ws.send(JSON.stringify({ type: "state", ...place(peer) }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    const boot = async (p) => {
      p.ips = [];
      presence.delete(p.id);
      let stderrText = "";
      p.child = spawn(binary, ["run", "--data", p.dir, "--app", p.dir], {
        env: { ...process.env, PATH: fakeBin + ":" + process.env.PATH, HOME: sampleHome, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      p.child.stderr.on("data", (chunk) => {
        stderrText += String(chunk);
        process.stderr.write(chunk);
      });
      live.add(p);
      p.ended = once(p.child, "exit");
      p.ended.then(() => live.delete(p));
      p.port = await until(async () => JSON.parse(await readFile(join(p.dir, "run/mcp.json"))).port);
      await until(async () => {
        const m = [...stderrText.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)].at(-1);
        assert.ok(m, `mesh listening not seen for ${p.name}`);
        p.ips = [`127.0.0.1:${m[1]}`];
      });
      await until(async () => {
        assert.equal(JSON.parse(await readFile(join(p.dir, "run/presence.json"))).online, true);
        assert.equal(presence.get(p.id)?.readyState, 1);
      });
      pushPeers();
      const boundAddr = p.ips[0];
      for (const peer of live) {
        await until(async () => {
          const ps = JSON.parse(await readFile(join(peer.dir, "mesh/cloud.json"), "utf8")).peers;
          const entry = Array.isArray(ps) ? ps.find((x) => x.id === p.id) : null;
          assert.equal(entry?.ips?.[0], boundAddr);
        });
      }
    };
    for (const p of peers) {
      await writeFile(join(p.dir, "mesh/cloud.json"), JSON.stringify({ origin, station: p.id, ...place(p) }));
      await boot(p);
    }
    const [alpha, beta] = peers;
    async function request(path, body, token, host = alpha) {
      const reply = await fetch("http://127.0.0.1:" + host.port + path, {
        method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(reply.status, 200);
      return reply.json();
    }
    await request("/admin-api/sessions", { title: "Peer test", runtime: "claude", profile: "local" });
    await request("/admin-api/sessions", { title: "Remote contract chat", runtime: "claude", profile: "local" }, null, beta);
    await request("/admin-api/sessions", { title: "Empty transcript", runtime: "claude", profile: "local" }, null, beta);
    const transcript = join(beta.dir, "transcripts", "agy");
    await mkdir(transcript, { recursive: true });
    await writeFile(join(transcript, "peer-history.jsonl"), [
      { type: "user", text: "Read the fixture" },
      { type: "thinking", text: "思".repeat(110) },
      { type: "tool", id: "read-1", name: "read_file", args: { path: "fixture.md" }, result: "Found fixture" },
      { type: "assistant", text: "Done" },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const betaDb = new DatabaseSync(join(beta.dir, "stillfail.db"), { timeout: 5000 });
    const otherRoom = join(root, "other-room");
    await mkdir(otherRoom);
    let betaChat;
    let emptyChat;
    try {
      betaChat = betaDb.prepare("SELECT key,token FROM sessions WHERE title=?").get("Remote contract chat");
      emptyChat = betaDb.prepare("SELECT key FROM sessions WHERE title=?").get("Empty transcript").key;
      betaDb.prepare("UPDATE sessions SET runtime='agy',runtime_session_id='peer-history',model='fixture-model' WHERE key=?").run(betaChat.key);
      const thread = betaDb.prepare("SELECT id FROM threads WHERE home=?").get(betaChat.key).id;
      betaDb.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES(?,1,'1.000000','message','person','lin@example.com','Peer message marker',1)").run(thread);
      betaDb.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at) VALUES(?,2,'9.000000','message','person','lin@example.com','Before ten',9),(?,3,'10.000000','message','person','lin@example.com','At ten',10)").run(thread, thread);
      betaDb.prepare("INSERT INTO sessions(key,connect,scope,title,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('chat:other','ember','chat:other','Private other workspace','claude','local',?,'isolated-token',1,1,'other')").run(otherRoom);
      betaDb.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at,home) VALUES('chat','CHAT','9.000000','Private other workspace',1,'chat:other')").run();
    } finally { betaDb.close(); }
    const db = new DatabaseSync(join(alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token;
    try { ({ token } = db.prepare("SELECT token FROM sessions LIMIT 1").get()); } finally { db.close(); }
    const mcpUrl = `http://127.0.0.1:${alpha.port}/mcp`;
    const mcpHttp = (body, auth = token) => fetch(mcpUrl, {
      method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: "Bearer " + auth } : {}) },
      body,
    });
    for (const method of ["initialize", "tools/list"]) {
      const response = await mcpHttp(JSON.stringify({ jsonrpc: "2.0", id: 1, method }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/json");
      const { result } = await response.json();
      if (method === "initialize") assert.equal(result.serverInfo.name, "still.fail");
      else assert.ok(result.tools.some((tool) => tool.name === "chat_list"));
    }
    for (const [auth, status] of [[null, 401], [token, 400]]) {
      const response = await mcpHttp("{", auth);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.ok((await response.json()).error);
    }
    const notification = await mcpHttp(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    assert.equal(notification.status, 202);
    assert.equal(notification.headers.get("content-type"), null);
    assert.equal(await notification.text(), "");
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(mcpUrl, { method, signal: AbortSignal.timeout(8000) });
      assert.equal(response.status, 405);
    }
    const mcp = async (name, args, caller = token, host = alpha) => {
      const response = await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1,
        params: { name, arguments: args } }, caller, host);
      assert.ok(response.result, JSON.stringify(response));
      return response.result;
    };
    const call = async (name, args, caller = token, host = alpha) => {
      const result = await mcp(name, args, caller, host);
      assert.ok(!result.isError, result.content[0].text);
      return result.content[0].text;
    };
    const describe = () => mcp("station_list", { station: "beta" });
    await until(async () => {
      const result = await describe();
      assert.ok(!result.isError, result.content[0].text);
      const station = JSON.parse(result.content[0].text);
      assert.equal(station.id, beta.id);
      assert.equal(station.version, "0.1.42");
      assert.equal(station.acceptAutoChats, true);
      assert.ok(station.load.checkedAt > 0);
      assert.ok(station.load.cpus > 0);
      assert.ok(station.load.memory.totalBytes > 0);
      assert.ok(station.load.disk.freeBytes > 0);
      assert.deepEqual(station.sandboxes.find((box) => box.name === "colab-t4"),
        { name: "colab-t4", kind: "colab", gpu: "T4", accounts: 1 });
    });
    const directory = JSON.parse(await call("station_list", {}));
    assert.ok(directory.stations.find((row) => row.id === beta.id).load.checkedAt > 0);
    const colabId = `sandbox:${beta.id}:colab-t4`;
    assert.equal(directory.stations.find((row) => row.id === colabId).accounts, 1);
    assert.equal(JSON.parse(await call("station_list", { station: colabId })).gpu, "T4");
    const list = await call("chat_list", { station: "beta", compact: true });
    assert.match(list, /CHAT\/[^ ]+ "Remote contract chat" \[unclassified\]/);
    assert.doesNotMatch(list, /Private other workspace/);
    assert.match(await call("search", { station: "beta", query: "Remote contract chat", kinds: ["chat"] }), /Remote contract chat/);
    const allSearch = await call("search", { query: "Peer", kinds: ["chat", "message"] });
    assert.match(allSearch, /## alpha \(this station\)[\s\S]*Peer test/);
    assert.match(allSearch, /## beta[\s\S]*Peer message marker/);
    for (const station of ["SeLf", "AlPhA", alpha.id.toUpperCase()]) {
      const ownSearch = await call("search", { station, query: "Peer", kinds: ["chat", "message"] });
      assert.match(ownSearch, /## alpha \(this station\)[\s\S]*Peer test/);
      assert.doesNotMatch(ownSearch, /## beta|Peer message marker/);
    }
    await call("chat_create", { station: "AlPhA", key: "own-alias", for: "person", title: "Own station alias", text: "Use this station." });
    assert.equal(row(alpha, "SELECT count(*) n FROM sessions WHERE title='Own station alias'").n, 1);
    assert.equal(row(beta, "SELECT count(*) n FROM sessions WHERE title='Own station alias'").n, 0);
    assert.match(await call("search", { station: "beta", query: "Peer Search Marker" }), /reference\.txt/);
    assert.match(await call("skill_read", { station: "beta", name: "peer-contract" }), /Sample peer skill/);
    assert.match(await call("skill_read", { station: "beta", name: "peer-contract", file: "REFERENCE" }), /Sample reference file/);
    const betaLink = `${origin}/o/team/${beta.id}/${encodeURIComponent(betaChat.key)}`;
    assert.match(await call("chat_read", { chat: betaLink }), /Peer message marker/);
    const beforeTen = await call("chat_read", { chat: betaLink, before: "10.000000" });
    assert.match(beforeTen, /Before ten/);
    assert.doesNotMatch(beforeTen, /At ten/);
    assert.equal((await mcp("chat_read", { chat: betaLink, before: "11.000000" })).isError, true);
    const history = await call("session_history", { chat: betaLink, limit: 4, max_chars: 100 });
    assert.ok(history.startsWith(`Session ${betaChat.key} (agy, fixture-model): entries #1–#4 of 5. Older ones: before=1.`), history);
    assert.match(history, /#1 thinking:\n思{100}… \(10 more characters\)/u);
    assert.match(history, /#2 tool_call read_file:[\s\S]*fixture\.md/);
    assert.match(history, /#3 tool_result:\nFound fixture/);
    assert.match(await call("session_history", { chat: betaLink, before: 1 }), /entries #0–#0 of 5\.[\s\S]*#0 user:\nRead the fixture/);
    assert.match(await call("session_history", { chat: betaChat.key, before: 2 }, betaChat.token, beta), /entries #0–#1 of 5/);
    assert.match(await call("session_history", { chat: `${betaLink}?history=${encodeURIComponent(betaChat.key)}&entry=1`, limit: 2 }), /entries #1–#2 of 5\./);
    assert.equal(await call("session_history", { chat: `${origin}/o/team/${beta.id}/${encodeURIComponent(emptyChat)}` }), `Session ${emptyChat} has no execution history yet.`);
    const otherLink = `${origin}/o/team/${beta.id}/chat%3Aother`;
    assert.equal((await mcp("chat_read", { chat: otherLink })).isError, true);
    assert.equal((await mcp("session_history", { chat: otherLink })).isError, true);
    assert.equal((await mcp("chat_archive", { chat: otherLink })).isError, true);
    const archiveDb = new DatabaseSync(join(beta.dir, "stillfail.db"), { timeout: 5000 });
    try {
      archiveDb.exec("CREATE TABLE IF NOT EXISTS password_requests (id TEXT PRIMARY KEY, ws TEXT NOT NULL, session TEXT NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)");
      const insert = archiveDb.prepare("INSERT INTO password_requests(id,ws,session,owner,status,at,body) VALUES(?,'team',?,'lin@example.com',?,1,?)");
      insert.run("p_pending_fixture", betaChat.key, "pending", '{"id":"p_pending_fixture","status":"pending","ws":"team","owner":"lin@example.com"}');
      insert.run("p_granted_fixture", betaChat.key, "granted", '{"id":"p_granted_fixture","status":"granted","ws":"team","owner":"lin@example.com"}');
    } finally { archiveDb.close(); }
    assert.match(await call("chat_archive", { chat: betaLink }), /^Archived /);
    await until(() => {
      const pending = row(beta, "SELECT status,body FROM password_requests WHERE id='p_pending_fixture'");
      assert.equal(pending.status, "withdrawn");
      assert.equal(JSON.parse(pending.body).archivePendingNotify, undefined);
      const granted = row(beta, "SELECT body FROM password_requests WHERE id='p_granted_fixture'");
      assert.ok(JSON.parse(granted.body).revokedAt > 0);
    });
    assert.match(await call("chat_archive", { chat: betaLink }), /^Already archived/);

    function row(host, sql, ...args) {
      const source = new DatabaseSync(join(host.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try { return source.prepare(sql).get(...args); } finally { source.close(); }
    }
    function recordMove(key, room) {
      const source = new DatabaseSync(join(alpha.dir, "stillfail.db"), { timeout: 5000 });
      try {
        source.prepare("INSERT INTO sessions(key,connect,scope,title,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES(?,'ember',?,'Moved fixture','claude','local',?,?,1,1,'handed:team')")
          .run(key, key, room, `moved:${key}`);
        source.prepare("INSERT INTO handed_over(session,station,ws,at) SELECT ?,?,ws,1 FROM sessions WHERE token=?")
          .run(key, beta.id, token);
      } finally { source.close(); }
    }
    const movedHistoryRoom = join(root, "moved-history");
    await mkdir(movedHistoryRoom);
    recordMove(betaChat.key, movedHistoryRoom);
    assert.match(await call("session_history", { chat: betaChat.key, before: 2 }), /entries #0–#1 of 5/);
    const oldHistoryLink = `${origin}/w/team/s/${alpha.id}/chats/${encodeURIComponent(betaChat.key)}`;
    assert.match(await call("chat_read", { chat: oldHistoryLink, before: "10.000000" }), /Before ten/);
    const parent = row(alpha, "SELECT key FROM sessions WHERE token=?", token).key;
    const parentLink = `${origin}/w/team/s/${alpha.id}/chats/${encodeURIComponent(parent)}`;
    const parentThread = row(alpha, "SELECT id FROM threads WHERE home=?", parent).id;
    const parentRoom = row(alpha, "SELECT workspace FROM sessions WHERE key=?", parent).workspace;
    const visibleCount = () => row(alpha, "SELECT count(*) n FROM entries WHERE thread=?", parentThread).n;
    const visibleBeforeNotices = visibleCount();
    const prompts = () => readFixturePrompts(parentRoom);
    const localClassified = JSON.parse(await call("chat_configure", { chat: "self", project: "Fixture Project", tags: ["local"] }));
    assert.ok(localClassified.updated);
    const localThread = row(alpha, "SELECT project,tags FROM threads WHERE id=?", parentThread);
    assert.equal(localThread.project, "Fixture Project");
    assert.deepEqual(JSON.parse(localThread.tags), ["local"]);
    const file = join(sampleHome, "reference.txt");
    const staged = join(beta.dir, "remote", "staged");
    await mkdir(staged, { recursive: true });
    const expired = join(staged, "a".repeat(64));
    await writeFile(expired, "unclaimed");
    await utimes(expired, new Date(Date.now() - 25 * 3600000), new Date(Date.now() - 25 * 3600000));
    const options = { for: "me", key: "lead-on-beta", title: "Remote child", text: "Check the attachment.", station: "beta", files: [file] };
    await call("chat_create", options);
    const child = row(beta, "SELECT key,token FROM sessions WHERE title='Remote child'");
    const childLink = `${origin}/o/team/${beta.id}/${encodeURIComponent(child.key)}`;
    const childThread = row(beta, "SELECT id FROM threads WHERE home=?", child.key).id;
    const opened = await until(() => {
      const first = row(beta, "SELECT text,attachments FROM entries WHERE thread=? AND text LIKE 'Led by %'", childThread);
      assert.ok(first);
      return first;
    });
    assert.match(opened.text, /Led by \[Peer test\]/);
    const attachment = JSON.parse(opened.attachments)[0];
    assert.equal(await readFile(attachment.path, "utf8"), "Peer Search Marker\n");
    assert.deepEqual(await readdir(join(beta.dir, "remote", "staged")), []);
    await until(() => {
      const turn = row(beta, "SELECT outcome,detail,declared FROM turns WHERE session_key=? ORDER BY started_at DESC LIMIT 1", child.key);
      assert.equal(row(alpha, "SELECT state FROM opened_chats WHERE child=?", child.key).state, "all_done", JSON.stringify(turn));
      assert.equal(visibleCount(), visibleBeforeNotices);
    });
    await until(async () => {
      const notice = (await prompts()).find((prompt) => prompt.includes('The chat you lead, "Remote child"'));
      assert.match(notice, /<message via="station" from="station" ts="\d+\.\d+">[\s\S]*ended its turn all_done: verified by the child/);
      assert.equal(visibleCount(), visibleBeforeNotices);
    });
    await call("chat_create", options);
    assert.equal(row(beta, "SELECT count(*) n FROM entries WHERE thread=? AND text LIKE 'Led by %'", childThread).n, 1);
    const read = await call("chat_read", { chat: childLink });
    const local = /^- (.+) \(19 bytes\)$/m.exec(read)?.[1];
    assert.ok(local?.startsWith(alpha.dir), read);
    assert.equal(await readFile(local, "utf8"), "Peer Search Marker\n");
    const large = join(attachment.path, "..", "large-fixture.txt");
    const largeSize = 16 * 1024 * 1024 + 1;
    await writeFile(large, "large fixture");
    await truncate(large, largeSize);
    const writes = new DatabaseSync(join(beta.dir, "stillfail.db"), { timeout: 5000 });
    try {
      writes.prepare("INSERT INTO entries(thread,n,ts,kind,author_kind,author,text,at,attachments) SELECT ?,MAX(n)+1,'123.000000','message','person','lin@example.com','Large fixture',123,? FROM entries WHERE thread=?")
        .run(childThread, JSON.stringify([{ path: large, size: largeSize, name: "large-fixture.txt" }]), childThread);
    } finally { writes.close(); }
    assert.match(await call("chat_read", { chat: childLink }), /Attachments left on station/);
    const requested = await call("chat_read", { chat: childLink, fetch: [large] });
    const downloaded = /^- (.+) \(16777217 bytes\)$/m.exec(requested)?.[1];
    assert.ok(downloaded?.startsWith(alpha.dir), requested);
    assert.equal((await stat(downloaded)).size, largeSize);
    await call("session_send", { to: parentLink, text: "A peer letter back", files: [attachment.path] }, child.token, beta);
    const letter = row(alpha, "SELECT text,letter,attachments FROM letters WHERE thread=? AND text LIKE '%A peer letter back'", parentThread);
    assert.match(letter.text, /From \[Remote child\]/);
    assert.equal(JSON.parse(letter.letter).link, childLink);
    assert.equal(await readFile(JSON.parse(letter.attachments)[0].path, "utf8"), "Peer Search Marker\n");
    assert.deepEqual(await readdir(join(alpha.dir, "remote", "staged")), []);
    const movedChildRoom = join(root, "moved-child");
    await mkdir(movedChildRoom);
    recordMove(child.key, movedChildRoom);
    const movedAttachment = await call("chat_read", { chat: child.key, fetch: [large] });
    assert.match(movedAttachment, /Fetched here:/);
    assert.ok(movedAttachment.includes(downloaded));
    const legacy = new DatabaseSync(join(beta.dir, "stillfail.db"), { timeout: 5000 });
    try { legacy.prepare("UPDATE opened_chats SET led=NULL WHERE child=?").run(child.key); }
    finally { legacy.close(); }
    await call("chat_configure", { chat: childLink, for: "person" });
    assert.equal(row(alpha, "SELECT led FROM opened_chats WHERE child=?", child.key).led, 0);
    assert.equal(row(beta, "SELECT led FROM opened_chats WHERE child=?", child.key).led, 0);
    // (as chat-configure.ts: a chat's project and tags are set apart from who leads it)
    await assert.rejects(call("chat_configure", { chat: childLink, for: "me", project: "Fixture Project", tags: ["remote", "old"] }), /project\/tags cannot be combined with runtime, model, preset, repick or for changes/);
    await call("chat_configure", { chat: childLink, for: "me" });
    await call("chat_configure", { chat: childLink, project: "Fixture Project", tags: ["remote", "old"] });
    const edited = JSON.parse(await call("chat_configure", { chat: childLink, tags_add: ["new"], tags_remove: ["old"] }));
    assert.deepEqual(edited.tags, ["remote", "new"]);
    const remoteThread = row(beta, "SELECT project,tags FROM threads WHERE id=?", childThread);
    assert.equal(remoteThread.project, "Fixture Project");
    assert.deepEqual(JSON.parse(remoteThread.tags), ["remote", "new"]);
    assert.equal(row(alpha, "SELECT led FROM opened_chats WHERE child=?", child.key).led, 1);
    assert.equal(row(beta, "SELECT led FROM opened_chats WHERE child=?", child.key).led, 1);
    const backToken = row(beta, "SELECT token FROM sessions WHERE key=?", emptyChat).token;
    await call("chat_create", { for: "me", key: "lead-on-alpha", title: "Remote child on alpha", text: "Answer the other way.", station: "alpha", model: "claude-sonnet-4-5", effort: "low", speed: "standard", fast: false, context: 100000 }, backToken, beta);
    const madeOnAlpha = row(alpha, "SELECT key,model,effort,speed,fast,context FROM sessions WHERE title='Remote child on alpha'");
    const { key: reverse, model, effort, speed, fast, context } = madeOnAlpha;
    assert.deepEqual({ model, effort, speed, fast, context }, { model: "claude-sonnet-4-5", effort: "low", speed: "standard", fast: 0, context: 100000 });
    await until(() => assert.equal(row(beta, "SELECT state FROM opened_chats WHERE child=?", reverse).state, "all_done"));

    const hold = join(parentRoom, ".hold-notices");
    execFileSync("mkfifo", [hold]);
    const postParent = (text) => request(`/admin-api/threads/${parentThread}/messages`, { text });
    await postParent("Hold this turn");
    await until(async () => assert.ok((await prompts()).some((prompt) => prompt.includes("Hold this turn"))));
    await postParent("Mark the parent as already steered");
    await until(() => assert.ok(row(alpha, "SELECT d.delivered_at FROM deliveries d JOIN entries e ON e.thread=d.thread AND e.n=d.n WHERE d.session=? AND e.text=?", parent, "Mark the parent as already steered").delivered_at));
    await postParent("Batch visible message one");
    await postParent("Batch visible message two");
    await call("session_send", { to: parentLink, text: "Batch letter" }, child.token, beta);
    const beforeBatchNotices = visibleCount();
    for (const n of [1, 2, 3]) {
      const key = `queued-notice-${n}`;
      await call("chat_create", { station: "beta", key, for: "me", title: `Queued notice ${n}`, text: "Finish while the parent is busy." });
      await until(() => assert.equal(row(alpha, "SELECT state FROM opened_chats WHERE parent=? AND key=?", parent, key).state, "all_done"));
    }
    assert.equal(visibleCount(), beforeBatchNotices);
    await writeFile(hold, "");
    await until(async () => {
      const batches = (await prompts()).filter((prompt) => /The chat you lead, "Queued notice [123]"/.test(prompt));
      assert.equal(batches.length, 1);
      assert.equal((batches[0].match(/<message via="station" from="station" ts="\d+\.\d+">/g) ?? []).length, 3);
      for (const n of [1, 2, 3]) assert.ok(batches[0].includes(`The chat you lead, "Queued notice ${n}"`));
      for (const text of ["Batch visible message one", "Batch visible message two", "Batch letter"]) assert.ok(batches[0].includes(text), batches[0]);
      assert.equal(row(alpha, "SELECT count(*) n FROM deliveries WHERE session=? AND delivered_at IS NULL", parent).n, 0);
      assert.equal(row(alpha, "SELECT count(*) n FROM letter_deliveries WHERE session=? AND delivered_at IS NULL", parent).n, 0);
      assert.equal(visibleCount(), beforeBatchNotices);
    });

    const fifo = join(beta.dir, "normal-task");
    execFileSync("mkfifo", [fifo]);
    const task = (args) => call("station_task", { station: "beta", ...args }).then(JSON.parse);
    const normal = await task({ action: "run", key: "blocked-normal", name: "Normal task", command: `cat "${fifo}"` });
    assert.equal(normal.job.state, "running");
    assert.ok(normal.job.pgid > 0);
    const smallFifo = join(beta.dir, "small-task");
    execFileSync("mkfifo", [smallFifo]);
    const small = await task({ action: "run", key: "canary-small", name: "Small task", command: `cat "${smallFifo}"`, small: true });
    assert.notEqual(small.job.queued, true);
    await until(async () => {
      const running = await task({ action: "get", key: "canary-small" });
      assert.ok(running.job.pgid > 0);
    });
    const waiting = await task({ action: "run", key: "second-small", name: "Queued small task", command: "printf 'second small task ran\\n'", small: true });
    assert.equal(waiting.job.queued, true);
    assert.equal(waiting.queue.why, "small");
    assert.equal(waiting.queue.place, 1);
    assert.ok(waiting.queue.load.checkedAt > 0);
    const persisted = new DatabaseSync(join(beta.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = persisted.prepare("SELECT state, queued, screen, small, pgid, ran_at FROM jobs WHERE id=?").get(waiting.job.id);
      assert.equal(row.state, "running");
      assert.equal(row.queued, 1);
      assert.equal(row.small, 1);
      assert.equal(row.pgid, null);
      assert.equal(row.ran_at, null);
    } finally { persisted.close(); }
    beta.child.kill("SIGTERM");
    assert.deepEqual(await beta.ended, [0, null]);
    await boot(beta);
    await until(async () => {
      assert.equal((await task({ action: "get", key: "second-small" })).job.queued, true);
      assert.ok((await task({ action: "get", key: "canary-small" })).job.pgid > 0);
    });
    await writeFile(smallFifo, "");
    await until(async () => {
      const result = await task({ action: "get", key: "second-small" });
      assert.equal(result.job.state, "exited");
      assert.equal(result.job.exitCode, 0);
    });
    await until(async () => {
      const receipt = (await prompts()).find((prompt) => prompt.includes("Remote task second-small on "));
      assert.match(receipt, /<message via="station" from="station" ts="\d+\.\d+">/);
      assert.equal(row(alpha, "SELECT count(*) n FROM entries WHERE thread=? AND text LIKE 'Remote task %'", parentThread).n, 0);
    });
    const complete = new DatabaseSync(join(beta.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row = complete.prepare("SELECT state, queued, screen, small, ran_at, started_at FROM jobs WHERE id=?").get(waiting.job.id);
      assert.equal(row.state, "exited");
      assert.equal(row.queued, 0);
      assert.equal(row.small, 1);
      assert.equal(row.screen, 0);
      assert.equal(row.ran_at, row.started_at);
      assert.ok(row.ran_at > 0);
    } finally { complete.close(); }
    // No station named (host_sessions scheduling_task.pion): the workspace's scheduler names one of the two as they
    // describe themselves, the task runs there as one named, and what no station has starts nothing anywhere.
    const auto = (args) => mcp("station_task", { station: "auto", ...args });
    const jobsNamed = (name) => peers.map((p) => row(p, "SELECT count(*) n FROM jobs WHERE name=?", name).n);
    const os = process.platform;
    const placedArgs = { action: "run", key: "auto-placed", name: "Placed task", command: "printf 'placed task ran\\n'", require: { os }, prefer: { stickyStation: beta.id } };
    const placed = await auto(placedArgs);
    assert.ok(!placed.isError, placed.content[0].text);
    const went = JSON.parse(placed.content[0].text);
    assert.equal(went.station, beta.id);
    assert.equal(went.placement.policy, "builtin");
    assert.equal(went.placement.rule, "builtin:compute_task");
    assert.deepEqual(went.placement.candidates.map((c) => c.targetId).sort(), [alpha.id, beta.id].sort());
    assert.ok(went.job.id);
    await until(async () => {
      const got = await task({ action: "get", key: "auto-placed" });
      assert.equal(got.job.id, went.job.id);
      assert.equal(got.job.state, "exited");
      assert.equal(got.job.exitCode, 0);
    });
    assert.deepEqual(jobsNamed("Placed task"), [0, 1]);
    // (the same key again is the same task where it was placed, whatever would be preferred now)
    const again = JSON.parse(await call("station_task", { ...placedArgs, station: "auto", prefer: { stickyStation: alpha.id } }));
    assert.equal(again.station, beta.id);
    assert.equal(again.placement.action, "kept");
    assert.deepEqual(jobsNamed("Placed task"), [0, 1]);
    const refused = await auto({ action: "run", key: "auto-refused", name: "Refused task", command: "true", require: { os: "plan9" } });
    assert.equal(refused.isError, true);
    const why = JSON.parse(refused.content[0].text);
    assert.equal(why.placement.action, "reject");
    // (each station left out once a tier of the built-in rule's two, and beta's Colab VMs too: no GPU, label, pool or
    // name asks for them, host_sessions scheduling_task.pion `sched_task_world_rows`)
    const colabs = ["g4", "l4", "t4"].map((gpu) => `sandbox:${beta.id}:colab-${gpu}`);
    assert.deepEqual([...new Set(why.filteredOut.map((f) => `${f.targetId} ${f.code}`))].sort(), [...[alpha.id, beta.id].map((id) => `${id} REQUIRE_OS`), ...colabs.map((id) => `${id} TARGET_KIND`)].sort());
    assert.equal(why.filteredOut.length, 10);
    const explained = JSON.parse(await call("station_task", { station: "auto", action: "run", key: "auto-explained", name: "Explained task", command: "true", explain: true, prefer: { stickyStation: beta.id } }));
    assert.equal(explained.station, beta.id);
    assert.equal(explained.trace.scored.length, 2);
    assert.equal(explained.job, undefined);
    // (a GPU task no station can take: beta's Colab G4 is woken for it, as its card asks)
    const gpu = JSON.parse(await call("station_task", { station: "auto", action: "run", key: "auto-gpu", name: "Explained task", command: "true", explain: true, require: { gpu: true, labels: { gpu: "G4" } } }));
    assert.equal(gpu.station, colabs[0]);
    assert.equal(gpu.placement.action, "wakeup");
    assert.equal(gpu.job, undefined);
    assert.deepEqual([jobsNamed("Refused task"), jobsNamed("Explained task")], [[0, 0], [0, 0]]);
    // (what it asks of the machine is checked as the station that would run it checks it, before any is picked)
    for (const require of [{ cpus: 0.5 }, { memoryMaxBytes: 1024 }]) {
      const fraction = await auto({ action: "run", key: "auto-fraction", name: "Fraction task", command: "true", require });
      assert.equal(fraction.isError, true);
      assert.match(fraction.content[0].text, /^require: (cpus must be a whole number from 1 to 1024|memoryMaxBytes must be a whole number of bytes, 64 MiB at least): nothing was started/);
    }
    const smallScreen = await auto({ action: "run", key: "auto-small-screen", name: "Fraction task", command: "true", small: true, require: { screen: true } });
    assert.match(smallScreen.content[0].text, /^a small task cannot use the screen: nothing was started/);
    assert.deepEqual(jobsNamed("Fraction task"), [0, 0]);
    // Three tasks placed one after the other on alpha's two slots: each held there until alpha's word counts it (host_sessions
    // scheduling_observe.pion), never twice once it does, so the first two go to alpha and the third to beta, however
    // soon alpha's describe says them.
    const holds = [0, 1, 2].map((i) => join(root, `held-${i}`));
    for (const f of holds) execFileSync("mkfifo", [f]);
    const held = [];
    for (const [i, f] of holds.entries()) {
      const got = await auto({ action: "run", key: `auto-held-${i}`, name: "Held task", command: `cat "${f}"`, prefer: { stickyStation: alpha.id } });
      assert.ok(!got.isError, got.content[0].text);
      held.push(JSON.parse(got.content[0].text));
    }
    assert.deepEqual(held.map((h) => [h.station, h.placement.action]), [[alpha.id, "admit_now"], [alpha.id, "admit_now"], [beta.id, "admit_now"]]);
    // (and alpha says its slots taken as its queue counts them)
    await until(async () => {
      const said = JSON.parse(await call("station_list", { station: "alpha" })).scheduling;
      assert.deepEqual([said.taskCpuSlots, said.busyCpuSlots, said.freeCpuSlots, said.queuedTasks], [2, 2, 0, 0]);
    });
    // (a task that takes the screen, whichever way it asks, goes where a station says it has one, and takes it there)
    for (const [i, screen] of [{ screen: true }, { require: { screen: true } }].entries()) {
      const onScreen = await auto({ action: "run", key: `auto-screen-${i}`, name: "Screen task", command: "true", ...screen });
      assert.ok(!onScreen.isError, onScreen.content[0].text);
      assert.equal(JSON.parse(onScreen.content[0].text).station, beta.id);
    }
    assert.deepEqual(jobsNamed("Screen task"), [0, 2]);
    assert.equal(row(beta, "SELECT count(*) n FROM jobs WHERE name='Screen task' AND screen=1").n, 2);
    for (const f of holds) await writeFile(f, "");
    assert.deepEqual(jobsNamed("Held task"), [2, 1]);
    await until(() => assert.deepEqual(peers.map((p) => row(p, "SELECT count(*) n FROM jobs WHERE name='Held task' AND state='exited'").n), [2, 1]));
    const follow = await auto({ action: "get", key: "auto-placed" });
    assert.equal(follow.isError, true);
    assert.match(follow.content[0].text, /places run and prepare alone/);
    // Live two-station MCP secret_save -> peer mesh vault.capture worker dispatch -> vault.done (vault-elsewhere.test.ts:152-171).
    const vaultOwnerDb = new DatabaseSync(join(alpha.dir, "stillfail.db"), { timeout: 5000 });
    let alphaKey;
    try {
      alphaKey = vaultOwnerDb.prepare("SELECT key FROM sessions WHERE token=?").get(token).key;
      vaultOwnerDb.prepare("UPDATE sessions SET created_by='lin@example.com' WHERE key=?").run(alphaKey);
    } finally { vaultOwnerDb.close(); }
    const captureTok = "tok-elsewhere-0123456789abcdef";
    const remoteSaved = await call("secret_save", {
      name: "1Password item", kind: "token", reason: "keep it", about: "captured on beta",
      command: `pwd > capture-marker.txt && printf '%s' '${captureTok}'`, station: "beta",
    });
    assert.ok(!remoteSaved.includes(captureTok), "MCP secret_save reply must never leak captured secret");
    const capReqRow = row(alpha, "SELECT id, status, body FROM vault_requests WHERE session=? AND status='pending' ORDER BY rowid DESC LIMIT 1", alphaKey);
    assert.ok(capReqRow && capReqRow.id, "expected pending vault_requests row from remote capture");
    assert.ok(!capReqRow.body.includes(captureTok), "vault_requests body must never leak raw captured secret");
    const capReqBody = JSON.parse(capReqRow.body);
    assert.deepEqual(capReqBody.runOn, { id: beta.id, name: "beta" });
    const capCardRow = row(alpha, "SELECT card FROM entries WHERE thread=? AND card IS NOT NULL ORDER BY n DESC LIMIT 1", parentThread);
    assert.ok(capCardRow && capCardRow.card, "expected save card posted in chat");
    assert.equal(JSON.parse(capCardRow.card).vault.station, "beta");
    const roomHash = createHash("sha256").update(JSON.stringify(["team", alpha.id, alphaKey])).digest("hex");
    const betaMarker = (await readFile(join(beta.dir, "remote", "sessions", roomHash, "work", "capture-marker.txt"), "utf8")).trim();
    assert.ok(betaMarker.endsWith(`/remote/sessions/${roomHash}/work`), betaMarker);
    // Failing capture command on beta scrubs the secret from stderr and returns exit code 2.
    const badCap = await mcp("secret_save", {
      name: "Bad", kind: "token", reason: "x", about: "fail",
      command: `printf '${captureTok}'; echo 'oops ${captureTok}' >&2; exit 2`, station: "beta",
    });
    assert.equal(badCap.isError, true);
    assert.match(badCap.content[0].text, /exit code 2/);
    assert.ok(badCap.content[0].text.includes("oops [已隐藏]"), badCap.content[0].text);
    assert.ok(!badCap.content[0].text.includes(captureTok), "failing capture error must scrub secret");
    // Remote save with value instead of command is refused.
    const noCmdCap = await mcp("secret_save", { name: "V", kind: "token", reason: "x", value: "v", station: "beta" });
    assert.equal(noCmdCap.isError, true);
    assert.match(noCmdCap.content[0].text, /give command/);
    // A named describe must have the same top-level fields when the Hub carries it.
    const hub = { url: origin.replace("http:", "ws:") + "/hub", workspaces: ["team"] };
    for (const peer of peers) presence.get(peer.id).send(JSON.stringify({ type: "state", ...place(peer), hub }));
    await until(() => assert.equal(hubState.get(beta.id)?.acceptAutoChats, true));
    await until(async () => {
      const attempts = hubAsked;
      const result = JSON.parse(await call("station_list", { station: "beta" }));
      assert.ok(hubAsked > attempts);
      assert.equal(result.version, "0.1.42");
      assert.ok(result.load.cpus > 0);
      assert.deepEqual(result.sandboxes.find((box) => box.name === "colab-t4"),
        { name: "colab-t4", kind: "colab", gpu: "T4", accounts: 1 });
    });
    const betaConfig = JSON.parse(await readFile(join(beta.dir, "config.json"), "utf8"));
    await writeFile(join(beta.dir, "config.json"), JSON.stringify({ ...betaConfig, acceptAutoChats: false }));
    await until(() => assert.equal(hubState.get(beta.id)?.acceptAutoChats, false));
    await writeFile(fifo,"");
    beta.child.kill("SIGTERM");
    assert.deepEqual(await beta.ended, [0, null]);
    assert.equal((await describe()).isError, true);
  } finally {
    const children = [...live];
    for (const p of children) p.child.kill("SIGTERM");
    const deadline = setTimeout(() => { for (const p of live) p.child.kill("SIGKILL"); }, 5000);
    const exits = await Promise.all(children.map((p) => p.ended));
    clearTimeout(deadline);
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.close();
    await rm(root, { recursive: true, force: true });
    for (const status of exits) assert.deepEqual(status, [0, null]);
  }
});

test("SIGTERM exits promptly while cloud HTTP requests hang", async () => {
  const root = await mkdtemp(join(tmpdir(), "n3-http-cancel-"));
  const stalled = new Set();
  let seenHttp;
  const httpSeen = new Promise((resolve) => { seenHttp = resolve; });
  const server = createServer((req, _res) => {
    stalled.add(req.socket);
    req.socket.once("close", () => stalled.delete(req.socket));
    seenHttp(req.url);
  });
  const sockets = new WebSocketServer({ server });
  let child;
  let ended;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const dir = join(root, "alpha");
    const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
    await writeFile(join(dir, "BUILD"), "41");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
    const place = { workspace: "team", workspace_name: "Team", name: "alpha", peers: [{ id, name: "alpha", ips: [] }], relay_urls: [], relay_url: "", revocations: [], grant_keys: null };
    sockets.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "state", ...place }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    await writeFile(join(dir, "mesh/cloud.json"), JSON.stringify({ origin, station: id, ...place }));
    child = spawn(binary, ["run", "--data", dir, "--app", dir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" },
      stdio: ["ignore", "ignore", "inherit"],
    });
    ended = once(child, "exit");
    await until(async () => assert.equal(JSON.parse(await readFile(join(dir, "run/presence.json"))).online, true));
    // Wait until the background release-feed/catalog watcher has an active stalled HTTP request in flight.
    const url = await Promise.race([httpSeen, delay(5000).then(() => { throw new Error("expected cloud HTTP request"); })]);
    assert.match(url, /^\/(releases\/station(?:-beta)?\.json|v1\/models)$/);
    child.kill("SIGTERM");
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    const status = await ended;
    clearTimeout(killTimer);
    assert.deepEqual(status, [0, null], `expected clean SIGTERM exit, got ${JSON.stringify(status)}`);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await ended;
    }
    for (const sock of stalled) sock.destroy();
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
