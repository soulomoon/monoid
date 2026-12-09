// Black-box HTTP member-door parity tests (Batch 9C): Slack & connect CRUD routes
// (corresponds to station/test/slack-routes.test.ts: PUT /connects/:id preserves blanked
// secrets, invalid edits return 400 leaving config.json unchanged, enabling/disabling &
// deleting connects updates config.json, POST /connects/:id/reconnect & /session validate
// unknown connects with 404, viewer 403 RBAC, and cross-workspace isolation) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

setupRetireHarness();

test("blackbox HTTP: /connects/:id CRUD, blank-token preservation, invalid-edit rollback, RBAC & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [
      {
        id: "ds",
        kind: "slack",
        name: "Team Bot",
        workspace: "w1",
        enabled: false,
        slack: { appToken: "xapp-1-secret-app-token", botToken: "xoxb-secret-bot-token" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Viewer 403 RBAC & cross-workspace 404 isolation.
    assert.equal((await ask(homeViewer, "PUT", "/connects/ds", { name: "Hijack" })).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/connects/ds")).status, 403);
    assert.equal((await ask(joinedOwner, "PUT", "/connects/ds", { name: "W2 Hijack" })).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", "/connects/ds")).status, 404);
    assert.equal((await ask(joinedOwner, "POST", "/connects/ds/reconnect", {})).status, 404);

    // 2. Editing a connect keeps tokens left blank & updates requireMention in config.json.
    const editOk = await ask(homeOwner, "PUT", "/connects/ds", {
      enabled: false,
      requireMention: false,
      slack: { appToken: "", botToken: "" },
    });
    assert.equal(editOk.status, 200, editOk.text);
    const saved = readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds");
    assert.equal(saved?.requireMention, false);
    assert.equal(saved?.slack?.appToken, "xapp-1-secret-app-token");
    assert.equal(saved?.slack?.botToken, "xoxb-secret-bot-token");

    // 3. Invalid edit (unknown profile in bind) returns 400 and leaves config unchanged.
    const badEdit = await ask(homeOwner, "PUT", "/connects/ds", {
      requireMention: true,
      bind: { runtime: "claude", profile: "does-not-exist", model: "claude-opus-5-5" },
    });
    assert.equal(badEdit.status, 400, badEdit.text);
    assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds")?.requireMention, false);

    // 4. Nonexistent connect: reconnect is a 200 no-op (matching Node mine()), DELETE returns 404.
    const goneRec = await ask(homeOwner, "POST", "/connects/gone/reconnect", {});
    assert.equal(goneRec.status, 200, goneRec.text);
    assert.equal(goneRec.json?.ok, true);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/gone")).status, 404);

    // 5. Deleting connect removes it from config.json; second delete returns 404.
    const del1 = await ask(homeOwner, "DELETE", "/connects/ds");
    assert.equal(del1.status, 200, del1.text);
    assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds"), undefined);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/ds")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: live Slack Socket Mode app_mention -> ack + session turn + disconnect on disable
  {
    const ackedEnvelopes: string[] = [];
    const postedMessages: string[] = [];
    let wsConnected = false;
    let wsClosed = false;
    let activeWs: any = null;

    const wss = new WebSocketServer({ noServer: true });
    const slackServer = createServer((req, res) => {
      const url = req.url ?? "";
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (url.includes("apps.connections.open")) {
          const port = (slackServer.address() as AddressInfo).port;
          res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/socket-mode` }));
          return;
        }
        if (url.includes("auth.test")) {
          res.end(JSON.stringify({ ok: true, user_id: "U_BOT", bot_id: "B_BOT", team_id: "T_TEAM", user: "stillfail-bot" }));
          return;
        }
        if (url.includes("users.info")) {
          res.end(JSON.stringify({ ok: true, user: { id: "U_ALICE", name: "alice", real_name: "Alice", profile: { display_name: "Alice", email: "alice@example.com" } } }));
          return;
        }
        if (url.includes("conversations.info")) {
          res.end(JSON.stringify({ ok: true, channel: { id: "C123", name: "general", is_channel: true } }));
          return;
        }
        if (url.includes("chat.postMessage")) {
          postedMessages.push(body);
          res.end(JSON.stringify({ ok: true, ts: "1700000001.000200", channel: "C123" }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    slackServer.on("upgrade", (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        activeWs = ws;
        wsConnected = true;
        ws.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: "A1" } }));
        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.envelope_id) ackedEnvelopes.push(msg.envelope_id);
          } catch {}
        });
        ws.on("close", () => { wsClosed = true; });
      });
    });
    await new Promise<void>((r) => slackServer.listen(0, "127.0.0.1", r));
    const slackPort = (slackServer.address() as AddressInfo).port;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
      connects: [
        {
          id: "live-slack",
          kind: "slack",
          name: "Live Slack",
          workspace: "w1",
          enabled: true,
          slack: { appToken: "xapp-1-live-app-token", botToken: "xoxb-live-bot-token" },
          bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
        },
      ],
    });
    const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
    const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
    const p = await plane(() => ({ ...membership, workspaces: [] }));
    mkdirSync(join(a.data, "mesh"), { recursive: true });
    writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

    const fakeOut = fresh("out");
    const env = {
      PATH: binOf("a-reply"),
      FAKE_OUT: fakeOut,
      FAKE_STATION: "a",
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_SLACK_API: `http://127.0.0.1:${slackPort}/api`,
    };
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

    const station = await launch(a.data, a.app, env);
    const eps = [await bound()];
    try {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      await given("slack socket mode connected", () => wsConnected && activeWs !== null, station.err);

      // Deliver a live Socket Mode app_mention envelope.
      activeWs.send(JSON.stringify({
        envelope_id: "env-mention-1",
        type: "events_api",
        accepts_response_payload: false,
        payload: {
          type: "event_callback",
          team_id: "T_TEAM",
          event: {
            type: "app_mention",
            user: "U_ALICE",
            text: "<@U_BOT> hello from slack",
            ts: "1700000001.000100",
            channel: "C123",
            event_ts: "1700000001.000100",
          },
        },
      }));

      await given("socket mode envelope acknowledged", () => ackedEnvelopes.includes("env-mention-1"), station.err);

      // Verify the mention actually created a Slack session/thread and delivered 1 turn containing the mention text to the hub/agent.
      const owner = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(owner.helloReply.ok);
      const createdSession = await given("slack mention created session", async () => {
        const r = await adminRaw(owner.conn, "GET", "/sessions", { "stillfail-lang": "en" });
        if (r.status !== 200) return false;
        const body = JSON.parse(r.body.toString("utf8"));
        const list = Array.isArray(body) ? body : (body.sessions ?? []);
        return list.find((s: any) => s.connect === "live-slack") ?? false;
      }, station.err);
      assert.ok(createdSession, "Slack mention must create a session bound to live-slack");
      assert.equal(createdSession.key, "live-slack:C123:1700000001.000100", `expected exact Slack session key, got ${JSON.stringify(createdSession)}`);
      assert.equal(createdSession.createdBy, "slack:live-slack:U_ALICE", `expected exact Slack creator, got ${JSON.stringify(createdSession)}`);
      assert.equal(createdSession.scope, "thread", `expected thread scope, got ${JSON.stringify(createdSession)}`);

      const promptText = await given("agent turn received exact slack mention prompt", () => {
        const promptFiles = readdirSync(fakeOut).filter((f) => f.startsWith("prompt-") && f.endsWith(".json"));
        if (promptFiles.length === 0) return false;
        assert.equal(promptFiles.length, 1, `expected exactly 1 agent turn prompt, got ${JSON.stringify(promptFiles)}`);
        const text = readFileSync(join(fakeOut, promptFiles[0]!), "utf8");
        return text.includes("hello from slack") ? text : false;
      }, station.err);
      assert.ok(promptText.includes("hello from slack"), `prompt must contain exact Slack mention text: ${promptText}`);
      assert.ok(promptText.includes("C123/1700000001.000100"), `prompt must contain exact Slack thread: ${promptText}`);
      assert.ok(promptText.includes("Alice") || promptText.includes("U_ALICE"), `prompt must carry Slack sender identity: ${promptText}`);

      // Disable the connect via member door and verify Socket Mode disconnects cleanly.
      const bytes = Buffer.from(JSON.stringify({ enabled: false }));
      const dis = await adminRaw(owner.conn, "PUT", "/connects/live-slack", {
        "content-type": "application/json",
        "stillfail-lang": "en",
        "content-length": String(bytes.length),
      }, bytes);
      assert.equal(dis.status, 200, dis.body.toString("utf8"));
      await given("slack socket mode closed on disable", () => wsClosed, station.err);
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      for (const c of wss.clients) c.terminate();
      wss.close();
      slackServer.closeAllConnections();
      await new Promise<void>((r) => slackServer.close(() => r()));
    }
  }
});

test("blackbox HTTP: Slack auth.test invalid_auth stops reconnect after 1 call and pushes overview error on GET /events", { skip, timeout: 60000 }, async () => {
  let authTestCalls = 0;
  let markAuthArrived!: () => void;
  const authArrived = new Promise<void>((r) => { markAuthArrived = r; });
  let releaseAuth!: () => void;
  const authGate = new Promise<void>((r) => { releaseAuth = r; });
  let markAuthResponseSent!: () => void;
  const authResponseSent = new Promise<void>((r) => { markAuthResponseSent = r; });

  const slackServer = createServer(async (req, res) => {
    const url = req.url ?? "";
    if (url.endsWith("/auth.test")) {
      authTestCalls += 1;
      markAuthArrived();
      await authGate;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "invalid_auth" }), () => {
        markAuthResponseSent();
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "unexpected_endpoint" }));
  });
  await new Promise<void>((r) => slackServer.listen(0, "127.0.0.1", r));
  const slackPort = (slackServer.address() as AddressInfo).port;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [
      {
        id: "broken",
        kind: "slack",
        name: "Broken Slack",
        workspace: "w1",
        enabled: true,
        slack: { appToken: "xapp-1-broken-app-token", botToken: "xoxb-broken-bot-token" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_SLACK_API: `http://127.0.0.1:${slackPort}/api`,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);

    // Wait for Slack worker startup to reach auth.test (held by authGate) and register in ConnectsHandle
    // BEFORE subscribing to GET /events, so startup overview traffic is already settled and cannot mask
    // a missing `on_change.send(true)` after fatal auth failure.
    await authArrived;
    const brokenIn = (frame: any) => (frame?.connects ?? []).find((c: any) => c.id === "broken");
    const stateOf = (c: any) => c?.connection?.state ?? c?.status ?? "";
    const errorOf = (c: any) => c?.connection?.error ?? c?.last_error ?? c?.error ?? "";

    await given(
      "broken connect registered and startup updates probe settled before SSE subscribe",
      async () => {
        const res = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
        if (res.status !== 200) return false;
        const ov = JSON.parse(res.body.toString("utf8"));
        const c = brokenIn(ov);
        const st = stateOf(c);
        return (
          typeof ov?.updates?.[0]?.checkedAt === "number" &&
          c?.enabled === true &&
          st !== "" &&
          st !== "disabled" &&
          st !== "stopped_auth" &&
          st !== "error"
        );
      },
      station.err,
    );

    // Open an initial SSE stream first to obtain the current event cursor (`id: <cursor>`), because
    // `member_events.pion` only emits an immediate `overview` snapshot on a resumed stream (`?since=<cursor>`).
    const openStream = await owner.conn.openBi();
    await writeLine(openStream, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
    await openStream.finish();
    const openReader = new LineReader(openStream);
    const openHead = await openReader.line();
    assert.equal(openHead.status, 200);
    let openRaw = "";
    let since = "";
    for (;;) {
      const chunk = await openReader.chunk();
      assert.ok(chunk !== null, "initial /admin/api/events closed before sending cursor id");
      openRaw += chunk.toString("utf8");
      const m = openRaw.match(/^id:\s*(\S+)/m);
      if (m) {
        since = m[1]!;
        break;
      }
    }

    // Subscribe to the resumed GET /events?since=<cursor> SSE stream while auth.test is still held by authGate.
    const evStream = await owner.conn.openBi();
    await writeLine(evStream, {
      method: "GET",
      path: `/admin/api/events?since=${encodeURIComponent(since)}`,
      headers: { "stillfail-lang": "en" },
    });
    await evStream.finish();
    const evReader = new LineReader(evStream);
    const head = await evReader.line();
    assert.equal(head.status, 200);
    assert.equal(head.headers["stillfail-resumed"], "1", `expected resumed SSE stream header, got ${JSON.stringify(head.headers)}`);

    // Frame-by-frame SSE parser so post-auth overview assertions inspect only frames arriving AFTER auth.test releases.
    const overviewFrames: any[] = [];
    let rawSse = "";
    const pumpSse = (async () => {
      for (;;) {
        let chunk: Buffer | null;
        try {
          chunk = await evReader.chunk();
        } catch {
          break;
        }
        if (chunk === null) break;
        rawSse += chunk.toString("utf8");
        for (;;) {
          const sep = rawSse.indexOf("\n\n");
          if (sep < 0) break;
          const block = rawSse.slice(0, sep);
          rawSse = rawSse.slice(sep + 2);
          let evName = "";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (evName === "overview" && dataLines.length > 0) {
            try { overviewFrames.push(JSON.parse(dataLines.join("\n"))); } catch {}
          }
        }
      }
    })();

    await given(
      "initial resumed overview frame received before auth.test releases",
      () => overviewFrames.length >= 1,
      station.err,
    );

    // Assert every startup overview frame seen before auth.test releases shows broken connecting, NOT invalid_auth.
    const beforeBroken = brokenIn(overviewFrames[overviewFrames.length - 1]);
    assert.ok(beforeBroken && beforeBroken.enabled === true, `startup overview missing enabled broken connect: ${JSON.stringify(overviewFrames[overviewFrames.length - 1])}`);
    for (const f of overviewFrames) {
      const c = brokenIn(f);
      if (c) {
        assert.notEqual(stateOf(c), "stopped_auth", `connect must not be stopped_auth before auth.test answers: ${JSON.stringify(c)}`);
        assert.notEqual(stateOf(c), "error", `connect must not be error before auth.test answers: ${JSON.stringify(c)}`);
        assert.notEqual(errorOf(c), "slack auth.test: invalid_auth", `connect must not report invalid_auth before auth.test answers: ${JSON.stringify(c)}`);
      }
    }

    // Snapshot frame count AFTER SSE handshake settled, then release fatal invalid_auth response
    // and wait until the fake Slack HTTP server has actually flushed res.end(...) before starting the overview wait.
    const countBeforeRelease = overviewFrames.length;
    releaseAuth();
    await authResponseSent;

    // Wait for a NEW overview frame pushed specifically by `on_change.send(true)` after fatal auth.test failure.
    await given(
      "post-auth overview frame pushed with stopped_auth and exact invalid_auth error",
      () => {
        for (let i = countBeforeRelease; i < overviewFrames.length; i++) {
          const c = brokenIn(overviewFrames[i]);
          if (c && (stateOf(c) === "stopped_auth" || stateOf(c) === "error") && errorOf(c) === "slack auth.test: invalid_auth") {
            return true;
          }
        }
        return false;
      },
      station.err,
      2500,
    );

    const postFrames = overviewFrames.slice(countBeforeRelease);
    const matched = postFrames.map(brokenIn).find((c: any) => c && errorOf(c) === "slack auth.test: invalid_auth");
    assert.ok(matched, `expected post-auth overview frame with exact error, got ${JSON.stringify(postFrames)}`);
    assert.equal(errorOf(matched), "slack auth.test: invalid_auth");
    assert.ok(stateOf(matched) === "stopped_auth" || stateOf(matched) === "error", `expected stopped_auth/error state, got ${JSON.stringify(matched)}`);

    // Confirm GET /overview matches and auth.test was called exactly once (no reconnect loop).
    const ovRes = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
    assert.equal(ovRes.status, 200);
    const ovJson = JSON.parse(ovRes.body.toString("utf8"));
    const ovBroken = brokenIn(ovJson);
    assert.equal(errorOf(ovBroken), "slack auth.test: invalid_auth");
    assert.equal(authTestCalls, 1, `fatal auth.test must stop reconnect after 1 call, got ${authTestCalls}`);

    // End subscription event-driven by closing owner connection; pumpSse exits immediately on EOF.
    owner.conn.close(0, "done");
    await pumpSse;
  } finally {
    releaseAuth();
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    slackServer.closeAllConnections();
    await new Promise<void>((r) => slackServer.close(() => r()));
  }
});
