// Black-box HTTP parity tests (Batch 4B): local-status.test.ts (Unix status socket
// GET /healthz, GET /v1/status, GET /v1/status?watch=1 streaming updates, 404/method rejection,
// enrolled vs removed_at state) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function sockReq(socketPath: string, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : undefined,
      },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { out += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function openWatchStream(socketPath: string, path: string) {
  let req!: ReturnType<typeof httpRequest>;
  const lines: string[] = [];
  const waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  let buf = "";
  let ended = false;
  let streamErr: Error | null = null;
  const wake = () => {
    while (waiters.length) {
      const w = waiters.shift()!;
      if (streamErr) w.reject(streamErr);
      else w.resolve();
    }
  };
  const ready = new Promise<number>((resolve, reject) => {
    req = httpRequest({ socketPath, method: "GET", path }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            lines.push(line);
            wake();
          }
        }
      });
      res.on("end", () => { ended = true; wake(); });
      res.on("error", (err) => { streamErr = err; wake(); });
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  const nextLine = async (index: number): Promise<any> => {
    while (lines.length <= index) {
      if (streamErr) throw streamErr;
      if (ended) throw new Error(`watch stream ended before line #${index} (got ${lines.length})`);
      await new Promise<void>((resolve, reject) => waiters.push({ resolve, reject }));
    }
    return JSON.parse(lines[index]!);
  };
  const close = () => { try { req.destroy(); } catch {} };
  return { ready, nextLine, close, lines };
}

test("blackbox HTTP: Unix status.sock serves GET /healthz, GET /v1/status, GET /v1/status?watch=1 and rejects unknown routes", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const sockPath = join(a.data, "run", "status.sock");
    await given("status.sock exists", () => existsSync(sockPath), station.err);

    // GET /healthz -> 200
    const health = await sockReq(sockPath, "GET", "/healthz");
    assert.equal(health.status, 200, health.body);

    // GET /v1/status and GET /v1/status?watch=0 -> 200 JSON
    const st = await sockReq(sockPath, "GET", "/v1/status");
    assert.equal(st.status, 200, st.body);
    const snap = JSON.parse(st.body);
    assert.equal(snap.enrolled, true);
    assert.equal(snap.workspaceName, "Lab");
    assert.equal(typeof snap.agents?.busy, "number");
    assert.equal(typeof snap.agents?.warm, "number");
    assert.equal(typeof snap.agents?.total, "number");
    assert.equal(typeof snap.waiting, "number");
    assert.ok(Array.isArray(snap.tasks));

    const st0 = await sockReq(sockPath, "GET", "/v1/status?watch=0");
    assert.equal(st0.status, 200, st0.body);
    assert.equal(JSON.parse(st0.body).enrolled, true);

    // Disallowed method and unknown routes -> 404/405
    const postSt = await sockReq(sockPath, "POST", "/v1/status");
    assert.ok(postSt.status === 404 || postSt.status === 405, `POST /v1/status -> ${postSt.status}`);
    const adminPath = await sockReq(sockPath, "GET", "/admin/api/overview");
    assert.equal(adminPath.status, 404, `GET /admin/api/overview -> ${adminPath.status}`);
    const nothing = await sockReq(sockPath, "GET", "/nothing");
    assert.equal(nothing.status, 404, `GET /nothing -> ${nothing.status}`);

    // GET /v1/status?watch=1 streams initial snapshot immediately, pushes frame #2 on real state change,
    // and suppresses duplicate unchanged frames.
    const watch = openWatchStream(sockPath, "/v1/status?watch=1");
    try {
      const watchStatus = await watch.ready;
      assert.equal(watchStatus, 200);
      const first = await watch.nextLine(0);
      assert.equal(first.enrolled, true);
      assert.equal(first.workspaceName, "Lab");
      assert.equal(first.agents.busy, 0);

      // Create a session via member door, mark it running in SQLite, and emit a real sessions event.
      const member = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
      assert.ok(member.helloReply.ok);
      const created = await adminRaw(member.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
      assert.equal(created.status, 200, created.body.toString());
      const createdJson = JSON.parse(created.body.toString());
      const key = createdJson.key as string;
      const tid = createdJson.thread.id as number;

      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try {
        db.prepare("UPDATE sessions SET running = 1 WHERE key = ?").run(key);
      } finally {
        db.close();
      }
      // Trigger a real sessions event to wake LocalStatus's debounced watcher.
      const mark1 = await adminRaw(member.conn, "PUT", `/threads/${tid}/hidden`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ hidden: true })));
      assert.equal(mark1.status, 200, mark1.body.toString());

      let busyIdx = 1;
      let busyFrame: any = null;
      for (;;) {
        const frame = await watch.nextLine(busyIdx);
        if (frame.agents?.busy === 1) {
          busyFrame = frame;
          break;
        }
        busyIdx += 1;
      }
      assert.equal(busyFrame.agents.busy, 1, `expected busy=1 frame, got ${JSON.stringify(busyFrame)}`);
      assert.equal(busyFrame.tasks.length, 1);
      assert.equal(busyFrame.tasks[0].session, key);
      assert.equal(busyFrame.tasks[0].state, "working");
      assert.notDeepEqual(busyFrame, first);

      // Trigger an identical-status event (still busy=1), then clear running=0 and trigger another event:
      // the very next frame after busy=1 must be busy=0 (no duplicate busy=1 frame emitted).
      const markNoop = await adminRaw(member.conn, "PUT", `/threads/${tid}/hidden`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ hidden: true })));
      assert.equal(markNoop.status, 200, markNoop.body.toString());
      const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      try {
        db2.prepare("UPDATE sessions SET running = 0 WHERE key = ?").run(key);
      } finally {
        db2.close();
      }
      const mark2 = await adminRaw(member.conn, "PUT", `/threads/${tid}/hidden`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ hidden: false })));
      assert.equal(mark2.status, 200, mark2.body.toString());

      const cleared = await watch.nextLine(busyIdx + 1);
      assert.equal(cleared.agents.busy, 0, `expected frame #${busyIdx + 1} with busy=0 (no duplicate busy=1 frame), got ${JSON.stringify(cleared)}`);
      assert.deepEqual(cleared.tasks, []);
    } finally {
      watch.close();
    }

    // Adversarial fd-leak regression test: 130 consecutive ?watch=1 connect -> first frame -> destroy cycles
    // (exceeding the 128-client cap) must reclaim fds cleanly so /healthz and /v1/status still return 200.
    for (let i = 0; i < 130; i++) {
      const w = openWatchStream(sockPath, "/v1/status?watch=1");
      try {
        assert.equal(await w.ready, 200, `watch cycle #${i}`);
        const snap0 = await w.nextLine(0);
        assert.equal(snap0.enrolled, true);
      } finally {
        w.close();
      }
    }
    const healthAfter = await sockReq(sockPath, "GET", "/healthz");
    assert.equal(healthAfter.status, 200, `healthz after 130 watch disconnects: ${healthAfter.body}`);
    const statusAfter = await sockReq(sockPath, "GET", "/v1/status");
    assert.equal(statusAfter.status, 200, `status after 130 watch disconnects: ${statusAfter.body}`);
  } finally {
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: Unix status.sock reports enrolled=false when station has no workspace or removed_at", { skip, timeout: 60000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({
    ...membership,
    station: a.id,
    origin: p.origin,
    relay_url: "",
    relay_urls: [],
    revocations: [],
    removed_at: 1_790_000_000,
  }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  try {
    const sockPath = join(a.data, "run", "status.sock");
    await given("status.sock exists", () => existsSync(sockPath), station.err);
    const st = await sockReq(sockPath, "GET", "/v1/status");
    assert.equal(st.status, 200, st.body);
    assert.equal(JSON.parse(st.body).enrolled, false, st.body);
  } finally {
    await station.stop();
  }
});

test("blackbox HTTP: Unix status.sock ?watch=1 streams real turn busy 0 -> 1 -> 0 with fake runtime", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // Deterministic HTTP gate: fake claude blocks mid-turn on GET $FAKE_GATE_URL until the test observes busy=1.
  let gateHits = 0;
  let releaseGate!: () => void;
  const gateReleased = new Promise<void>((resolve) => { releaseGate = resolve; });
  const gateServer = createServer((_req, res) => {
    gateHits++;
    void gateReleased.then(() => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("go\n");
    });
  });
  await new Promise<void>((resolve) => gateServer.listen(0, "127.0.0.1", resolve));
  const gateAddr = gateServer.address() as { port: number };
  const gateUrl = `http://127.0.0.1:${gateAddr.port}/gate`;

  // Patch the fresh binOf("a-reply") claude script so it pauses at the gate right after emitting init.
  const fakeBin = binOf("a-reply");
  const claudePath = join(fakeBin, "claude");
  const origScript = readFileSync(claudePath, "utf8");
  const anchor = '  /usr/bin/curl -s -X POST "$url"';
  assert.ok(origScript.includes(anchor), "expected curl chat_post anchor in fake claude script");
  writeFileSync(claudePath, origScript.replace(anchor, `  /usr/bin/curl -sf "$FAKE_GATE_URL" >/dev/null 2>&1 || exit 1\n${anchor}`));
  chmodSync(claudePath, 0o755);

  const station = await launch(a.data, a.app, {
    PATH: fakeBin,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    FAKE_GATE_URL: gateUrl,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const sockPath = join(a.data, "run", "status.sock");
    await given("status.sock exists", () => existsSync(sockPath), station.err);

    const watch = openWatchStream(sockPath, "/v1/status?watch=1");
    try {
      assert.equal(await watch.ready, 200);
      const frame0 = await watch.nextLine(0);
      assert.equal(frame0.enrolled, true);
      assert.equal(frame0.agents.busy, 0);
      assert.deepEqual(frame0.tasks, []);

      const member = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
      assert.ok(member.helloReply.ok);
      const created = await adminRaw(member.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
      assert.equal(created.status, 200, created.body.toString());
      const { key, thread } = JSON.parse(created.body.toString()) as { key: string; thread: { id: number } };

      const sent = await adminRaw(member.conn, "POST", `/threads/${thread.id}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "run a real turn" })));
      assert.equal(sent.status, 200, sent.body.toString());

      // Watch stream must observe the live running turn: busy 0 -> 1.
      let idx = 1;
      let busyFrame: any = null;
      while (!busyFrame) {
        const f = await watch.nextLine(idx++);
        if (f.agents?.busy === 1) busyFrame = f;
      }
      assert.equal(busyFrame.agents.busy, 1);
      await given("fake runtime turn reaches HTTP gate", () => gateHits === 1, station.err);
      assert.equal(gateHits, 1, "fake runtime turn must be paused at the HTTP gate");
      assert.ok(busyFrame.tasks.some((t: any) => t.session === key && t.state === "working"), JSON.stringify(busyFrame.tasks));

      // Release the fake runtime gate so the turn completes and posts all_done -> busy 1 -> 0.
      releaseGate();
      let idleFrame: any = null;
      while (!idleFrame) {
        const f = await watch.nextLine(idx++);
        if (f.agents?.busy === 0) idleFrame = f;
      }
      assert.equal(idleFrame.agents.busy, 0);
      assert.deepEqual(idleFrame.tasks, []);
    } finally {
      releaseGate();
      watch.close();
    }
  } finally {
    releaseGate();
    await new Promise<void>((resolve) => gateServer.close(() => resolve()));
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: a status.sock that cannot be had (a full disk refusing it) leaves the station up without its local status", { skip, timeout: 60000 }, async () => {
  const a = stationDir({ language: "en", profiles: [] });
  // What host_status_listener cannot bind over, as a full disk refuses the socket's file: the station kept running
  // before only where it was had (main.pion ended with "cannot open status socket", and the launcher started it again).
  const sockPath = join(a.data, "run", "status.sock");
  mkdirSync(sockPath, { recursive: true });
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  try {
    // Ready and its agents' door serving (launch waits for both), and still running.
    assert.equal(station.alive(), true, station.err());
    assert.equal(statSync(sockPath).isDirectory(), true, "what was at status.sock is left as it was");
    await given("said as a warning", () => /the local status's socket is not had/.test(station.said()), station.err);
  } finally {
    await station.stop();
  }
});

// A ready station whose sessions actor stands still on one step past its limit (90 s, the launcher's for a Node's
// heartbeat; shortened here) ends the process with a failure, so its launcher starts the next and counts it, and the
// agents' runners stay for the next to take up.
test("blackbox HTTP: a ready station whose sessions actor stalls past its limit ends failed, its agents' runners left for the next", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const out = fresh("out");
  const stallOn = join(fresh("stall"), "now");
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: out,
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_TEST_SESSIONS_STALL_ON: stallOn,
    STILLFAIL_TEST_SESSIONS_STALL_END_MS: "3000",
  });
  const ended = new Promise<number | null>((resolve) => {
    if (station.child.exitCode !== null) resolve(station.child.exitCode);
    else station.child.once("exit", (code) => resolve(code));
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const runners = join(a.data, "run", "runners");
  const runnerPids = () => (existsSync(runners) ? readdirSync(runners).filter((n) => n.endsWith(".json")) : []).flatMap((f) => {
    try {
      const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
      return typeof info.runner === "number" ? [{ runner: info.runner as number, pgid: info.pgid as number | undefined }] : [];
    } catch {
      return [];
    }
  });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(member.helloReply.ok);
    const created = await adminRaw(member.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
    assert.equal(created.status, 200, created.body.toString());
    const { thread } = JSON.parse(created.body.toString()) as { thread: { id: number } };
    const sent = await adminRaw(member.conn, "POST", `/threads/${thread.id}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "a turn" })));
    assert.equal(sent.status, 200, sent.body.toString());
    // Its agent answered and kept warm under its runner.
    await given("the agent answered", () => existsSync(out) && readdirSync(out).some((n) => n.startsWith("post-")), station.err);
    const kept = await given("its runner", () => { const r = runnerPids().filter((x) => alive(x.runner)); return r.length > 0 ? r : null; }, station.err);
    // The actor stands still on the round that finds the mark. This request wakes it and is not waited for: an actor
    // that finds the mark first never answers it, and a station that ended tells its client nothing.
    writeFileSync(stallOn, "");
    void adminRaw(member.conn, "GET", "/overview", { "stillfail-lang": "en" }).catch(() => undefined);
    // (the limit's timer let go once the station ended, so this file's process does not stay for it)
    let limit: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([ended, new Promise<string>((r) => { limit = setTimeout(() => r("still running"), 30000); })]).finally(() => clearTimeout(limit));
    assert.equal(code, 1, `ended failed (exit 1, which the launcher counts against the engine): ${station.err()}`);
    assert.match(station.said(), /sessions actor: no round for \d+ s, on its round[^\n]*; the process ends without it, the launcher starting the next station/, station.err());
    for (const r of kept) assert.ok(alive(r.runner), `the agent's runner ${r.runner} left for the next station`);
  } finally {
    await ep.close().catch(() => undefined);
    if (station.alive()) await station.kill();
    for (const r of runnerPids()) {
      if (typeof r.pgid === "number") try { process.kill(-r.pgid, "SIGKILL"); } catch {}
      try { process.kill(r.runner, "SIGKILL"); } catch {}
    }
  }
});

test("blackbox HTTP: Unix status.sock serves GET/PUT /v1/bootstrap with strict validation, 413, idempotent no-op, and 0600 persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const sockPath = join(a.data, "run", "status.sock");
    await given("status.sock exists", () => existsSync(sockPath), station.err);

    // 1. Initial GET -> idle
    const r0 = await sockReq(sockPath, "GET", "/v1/bootstrap");
    assert.equal(r0.status, 200, r0.body);
    assert.deepEqual(JSON.parse(r0.body), {
      revision: 0,
      completed_revision: 0,
      state: "idle",
      accept_auto_chats: false,
      runtimes: {},
      error: null,
    });

    // 2. Strict 400 and 413 validation
    const r400a = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, extra: true }));
    assert.equal(r400a.status, 400, r400a.body);
    const r400b = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, runtimes: ["station"] }));
    assert.equal(r400b.status, 400, r400b.body);
    const r400c = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, runtimes: ["acp"] }));
    assert.equal(r400c.status, 400, r400c.body);
    const r413 = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, pad: "x".repeat(17000) }));
    assert.equal(r413.status, 413, r413.body);

    // 3. PUT revision 1 with accept_auto_chats: true and empty runtimes -> ready + 0600 bootstrap.json
    const r1 = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, accept_auto_chats: true, runtimes: [] }));
    assert.equal(r1.status, 200, r1.body);
    const j1 = JSON.parse(r1.body);
    assert.equal(j1.state, "ready");
    assert.equal(j1.revision, 1);
    assert.equal(j1.completed_revision, 1);
    assert.equal(j1.accept_auto_chats, true);
    assert.equal(statSync(join(a.data, "bootstrap.json")).mode & 0o777, 0o600);
    assert.equal(readJson(join(a.data, "config.json"))?.acceptAutoChats, true);

    // 4. Customer turns off acceptAutoChats via member door PUT /auto-chats -> same revision PUT MUST be pure no-op
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);
    const disable = await adminRaw(owner.conn, "PUT", "/auto-chats", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ enabled: false })));
    assert.equal(disable.status, 200, disable.body.toString());
    assert.equal(readJson(join(a.data, "config.json"))?.acceptAutoChats, false);

    const rNoop = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, accept_auto_chats: true, runtimes: [] }));
    assert.equal(rNoop.status, 200, rNoop.body);
    const jNoop = JSON.parse(rNoop.body);
    assert.equal(jNoop.state, "ready");
    assert.equal(jNoop.accept_auto_chats, false);
    assert.equal(readJson(join(a.data, "config.json"))?.acceptAutoChats, false);

    // 5. Revision 2 re-enables accept_auto_chats
    const r2 = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 2, accept_auto_chats: true, runtimes: [] }));
    assert.equal(r2.status, 200, r2.body);
    assert.equal(JSON.parse(r2.body).accept_auto_chats, true);
    assert.equal(readJson(join(a.data, "config.json"))?.acceptAutoChats, true);
  } finally {
    await ep.close().catch(() => undefined);
    await station.stop();
  }
});

test("blackbox HTTP: Unix status.sock PUT /v1/bootstrap with non-empty runtime reaches ready via live UpdatesDoor", { skip, timeout: 60000 }, async () => {
  const { grantKeys } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const fakeBin = fresh("fake-claude-bin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeClaude = join(fakeBin, "claude");
  writeFileSync(fakeClaude, "#!/bin/sh\necho '2.1.346 (Claude Code)'\n");
  chmodSync(fakeClaude, 0o755);

  const station = await launch(a.data, a.app, {
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  try {
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const sockPath = join(a.data, "run", "status.sock");
    await given("status.sock exists", () => existsSync(sockPath), station.err);

    // Wait for Updates initial check to complete (returns 503 "updates initializing" before ready, then 200 "ready")
    const ready = await given(
      "bootstrap with non-empty runtime reaches ready",
      async () => {
        const res = await sockReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] }));
        if (res.status === 503) return null;
        assert.equal(res.status, 200, res.body);
        return JSON.parse(res.body);
      },
      station.err,
    );
    assert.equal(ready.state, "ready");
    assert.equal(ready.revision, 1);
    assert.equal(ready.completed_revision, 1);
    assert.equal(ready.accept_auto_chats, true);
    assert.deepEqual(ready.runtimes.claude, { state: "installed", version: "2.1.346", error: null });
    assert.equal(readJson(join(a.data, "config.json"))?.bootstrapAutoChatsRevision, 1);
  } finally {
    await station.stop();
  }
});
