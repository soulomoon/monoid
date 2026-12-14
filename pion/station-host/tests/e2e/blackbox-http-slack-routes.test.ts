// Black-box HTTP member-door parity tests (Batch 9C): Slack & connect CRUD routes
// (corresponds to station/test/slack-routes.test.ts: PUT /connects/:id preserves blanked
// secrets, invalid edits return 400 leaving config.json unchanged, enabling/disabling &
// deleting connects updates config.json, POST /connects/:id/reconnect & /session validate
// unknown connects with 404, viewer 403 RBAC, and cross-workspace isolation) against
// `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { slackManifest } from "../../../../station/src/slack/index.ts";
import { FakeSlack, bot } from "../../../../station/test/slack-fake.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, rows, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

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

    // 4. Nonexistent connect: reconnect is a 200 no-op (matching Node mine()), DELETE refused 400 (Node's `save`).
    const goneRec = await ask(homeOwner, "POST", "/connects/gone/reconnect", {});
    assert.equal(goneRec.status, 200, goneRec.text);
    assert.equal(goneRec.json?.ok, true);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/gone")).status, 400);

    // 5. Deleting connect removes it from config.json; second delete refused 400.
    const del1 = await ask(homeOwner, "DELETE", "/connects/ds");
    assert.equal(del1.status, 200, del1.text);
    assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === "ds"), undefined);
    assert.equal((await ask(homeOwner, "DELETE", "/connects/ds")).status, 400);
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

// ── Slack's routes as station/test/slack-routes.test.ts asks them, through Slack's stand-in (station/test/slack-fake.ts) ──

type Json = any;
const configToken = (teamId: string, team: string, by: string) => ({
  accessToken: `xoxe.xoxp-${teamId}`,
  refreshToken: "xoxe-1",
  expiresAt: Date.now() + 3_600_000,
  teamId,
  by,
  owner: { team, teamDomain: null, teamIcon: null, user: "Ada", email: "ada@example.com", image: null },
});

/// The control plane as fault-replica-retire-harness.ts `plane` is, besides which its presence sockets can be closed as
/// the plane closes them (`removed`: 4004, the station taken out of its workspace).
async function removablePlane(stateOf: () => object) {
  const sockets = new Set<import("ws").WebSocket>();
  const server = createServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}")); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
      ws.send(JSON.stringify({ type: "state", relay_urls: [], revocations: [], ...stateOf() }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    remove: () => { for (const ws of sockets) ws.close(4004, "removed"); },
    close: () => { for (const ws of sockets) ws.terminate(); wss.close(); server.closeAllConnections(); server.close(); },
  };
}

/// A station as the Node test's rig: profiles cc (Claude) and cx (Codex), the Slack connect ds, Slack's stand-in with
/// its bot in `teamId`; its owner and a member (dev) of w1 on its member door, an owner of the joined w2 (cy).
async function slackRig(o: { teamId?: string; tokens?: Json[] } = {}) {
  const fake = await FakeSlack.start();
  // (each socket greeted as Slack's Socket Mode greets it, `hello` first)
  const push = fake.sockets.push.bind(fake.sockets);
  fake.sockets.push = (...ws) => { for (const w of ws) w.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: "A0DS" } })); return push(...ws); };
  bot(fake, { teamId: o.teamId ?? "T1" });
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value" } },
      { id: "cx", runtime: "codex", home: "homes/cx" },
    ],
    connects: [
      { id: "ds", kind: "slack", mode: "multi-session", bind: { runtime: "claude" }, slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T0", name: "Acme" }, botName: "ember" } },
    ],
    ...(o.tokens ? { slackConfigTokens: o.tokens } : {}),
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await removablePlane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: binOf("sr-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: fake.base });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bind(), await bind(), await bind(), await bind()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = (await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-owner", email: "owner@example.com" }))).conn;
  const dev = (await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-dev", email: "dev@example.com" }))).conn;
  const cy = (await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-cy", email: "cy@example.com" }))).conn;
  const bob = (await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "member", { sub: "u-bob", email: "bob@example.com" }))).conn;
  const ask = async (method: string, route: string, body?: unknown, who: Connection = owner): Promise<[number, Json]> => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(who, method, route, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: Json = text;
    try { json = JSON.parse(text); } catch {}
    return [r.status, json];
  };
  const get = async (route: string, who: Connection = owner) => (await ask("GET", route, undefined, who))[1];
  const saved = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
  const overview = async (who: Connection = owner) => get("/overview", who);
  const connectView = async (id: string, who: Connection = owner) => ((await overview(who)).connects ?? []).find((c: Json) => c.id === id);
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await fake.close();
    p.close();
  };
  return { a, p, fake, station, owner, dev, cy, bob, ask, get, saved, overview, connectView, out, close, path: join(a.data, "config.json") };
}

/// What Slack's app API keeps of an app's manifest, and what the station asked of it.
function appApi(fake: FakeSlack, start: Json = slackManifest("ember")) {
  const state = { manifest: start, updates: [] as Json[] };
  const scopes = (m: Json) => [...(m?.oauth_config?.scopes?.bot ?? [])].sort().join(",");
  fake.answer("apps.manifest.export", () => ({ ok: true, manifest: state.manifest }));
  fake.answer("apps.manifest.validate", { ok: true });
  fake.answer("apps.manifest.update", (s) => {
    const next = JSON.parse(s.params.manifest!);
    const changed = scopes(state.manifest) !== scopes(next);
    state.updates.push(next);
    state.manifest = next;
    return { ok: true, permissions_updated: changed };
  });
  fake.answer("apps.icon.set", { ok: false, error: "app_not_owned_by_manager_app" });
  return state;
}

test("blackbox HTTP: connects from tokens, edits, connections, single-session binds, owners, identities, token checks, config tokens, a heard message and workspaces through Slack's stand-in", { skip, timeout: 85000 }, async () => {
  const t = await slackRig();
  try {
    assert.equal((await t.connectView("ds")).createdBy, null, "older connects have none (until edited: then whoever edits it)");
    // A new connect from tokens: bad ones refused with what is wrong; named as its bot is in Slack, the next ember-2;
    // an app id given kept.
    const [bad, said] = await t.ask("POST", "/connects", { bind: { runtime: "claude" }, slack: { appToken: "xoxb-1", botToken: "xapp-1" } });
    assert.equal(bad, 400);
    assert.match(String(said.error), /^Bot Token 应以 xoxb- 开头；App-Level Token 应以 xapp- 开头/);
    assert.equal((await t.ask("POST", "/connects", { slack: { appToken: "xapp-1", install: "nope" } }))[1].error?.startsWith("app 尚未安装：请先在 Slack 中安装"), true);
    const [ok, made] = await t.ask("POST", "/connects", { bind: { runtime: "codex" }, slack: { appToken: " xapp-2-x ", botToken: "xoxb-2-y", appId: "A0GIVEN" } });
    assert.equal(ok, 200, JSON.stringify(made));
    assert.equal(made.id, "ember");
    assert.equal((await t.ask("POST", "/connects", { bind: { runtime: "codex" }, slack: { appToken: "xapp-3", botToken: "xoxb-3" } }))[1].id, "ember-2");
    const ember = t.saved().connects.find((c: Json) => c.id === "ember");
    assert.deepEqual([ember.slack.appToken, ember.slack.appId, ember.bind.runtime, ember.kind], ["xapp-2-x", "A0GIVEN", "codex", "slack"]);
    for (const id of ["ember", "ember-2"]) assert.equal((await t.ask("DELETE", `/connects/${id}`))[0], 200);
    // Created by whom made it.
    assert.deepEqual(ember.createdBy, { id: "owner@example.com", name: "Lin" });

    // Editing keeps tokens left blank, writes config.json 0600; known by its bot's name in its workspace as Slack says,
    // connected, shown masked.
    const [st2, ans2] = await t.ask("PUT", "/connects/ds", { bind: { model: "deepseek-flash" }, slack: { appToken: "", botToken: "" } });
    assert.equal(st2, 200, JSON.stringify(ans2));
    await given("the workspace as Slack says", () => t.saved().connects[0].slack.team?.id === "T1" || null, t.station.err);
    await given("connected again after the edit", async () => (await t.connectView("ds"))?.connection?.state === "connected" || null, async () => `${JSON.stringify(await t.connectView("ds"))} ${t.fake.seen.map((x) => x.method)} sockets=${t.fake.sockets.length}`);
    const s0 = t.saved().connects[0];
    assert.deepEqual([s0.slack.team, s0.slack.botName, s0.slack.botToken, s0.slack.appId, s0.bind.model], [{ id: "T1", name: "Acme" }, "ember", "xoxb-bbbbbbbbbbbb", "A0DS", "deepseek-flash"]);
    assert.equal(statSync(t.path).mode & 0o777, 0o600);
    const view = await t.connectView("ds");
    assert.deepEqual([view.name, view.team, view.connection.state, view.slack.botToken], ["ember", "Acme", "connected", "xoxb-…bbbb"]);
    assert.deepEqual(view.connection.workspace, { team: "Acme", teamId: "T1", url: "https://acme.slack.com/", botUserId: "UBOT", botName: "ember", botImage: "https://avatars.slack-edge.com/ember_72.png" });

    // Adding, turning off and deleting connects follows through to their connections.
    const sockets = () => t.fake.sockets.filter((w) => w.readyState === w.OPEN).length;
    await given("ds's socket", () => sockets() === 1 || null, t.station.err);
    assert.equal((await t.ask("PUT", "/connects/gpt", { bind: { runtime: "codex" }, slack: { appToken: "xapp-2-cccccccccc", botToken: "xoxb-dddddddddd" } }))[0], 200);
    await given("gpt's socket", () => sockets() === 2 || null, t.station.err);
    await t.ask("PUT", "/connects/gpt", { bind: { runtime: "claude" } });
    assert.equal(t.saved().connects.find((c: Json) => c.id === "gpt").bind.runtime, "claude", "a connect's runtime can change");
    await t.ask("PUT", "/connects/gpt", { enabled: false });
    await given("gpt's socket closed", () => sockets() === 1 || null, t.station.err);
    assert.deepEqual((await t.connectView("gpt")).connection, { state: "disabled" });
    await t.ask("DELETE", "/connects/gpt");
    assert.deepEqual(t.saved().connects.map((c: Json) => c.id), ["ds"]);
    assert.deepEqual(await t.ask("DELETE", "/connects/gpt"), [400, { error: "unknown connect gpt" }]);
    await t.ask("PUT", "/connects/bare", { bind: { runtime: "claude" } });
    assert.equal((await t.connectView("bare")).connection.state, "no_tokens");
    assert.equal((await t.ask("DELETE", "/connects/bare"))[0], 200);

    // One that cannot connect says why.
    t.fake.answer("auth.test", (x) => (x.auth === "xoxb-broken" ? { ok: false, error: "invalid_auth" } : { ok: true, user_id: "UBOT", user: "ember_bot", team: "Acme", team_id: "T1", url: "https://acme.slack.com/", bot_id: "BBOT" }));
    await t.ask("PUT", "/connects/broken", { bind: { runtime: "claude" }, slack: { appToken: "xapp-9", botToken: "xoxb-broken" } });
    await given("its error said", async () => (await t.connectView("broken"))?.connection?.state === "error" || null, t.station.err);
    assert.deepEqual((await t.connectView("broken")).connection, { state: "error", error: "slack auth.test: invalid_auth" });
    assert.equal((await t.ask("DELETE", "/connects/broken"))[0], 200);

    // Invalid edits refused, the config unchanged.
    const before = readFileSync(t.path, "utf8");
    const badRt = await t.ask("PUT", "/connects/x", { bind: { runtime: "nope" } });
    assert.equal(badRt[0], 400);
    assert.match(badRt[1].error, /unknown runtime/);
    assert.deepEqual(await t.ask("PUT", "/connects/y", {}), [400, { error: "runtime is required" }]);
    assert.deepEqual(await t.ask("PUT", "/connects/ds", { bind: { profile: "cx" } }), [400, { error: "「cx」无法运行 claude" }]);
    assert.deepEqual(await t.ask("PUT", "/connects/ds", { bind: { profile: "cc", model: "opus" } }), [400, { error: "「cc」无法运行 opus" }]);
    assert.equal((await t.ask("PUT", "/connects/ds", { bind: { effort: "ultra" } }))[0], 400);
    const strBody = await t.ask("PUT", "/connects/ds", JSON.stringify("{"));
    assert.equal(strBody[0], 200, `a body that is a string is no object: {} ${JSON.stringify(strBody)}`);
    assert.equal(readFileSync(t.path, "utf8").includes("nope"), false);
    assert.equal(JSON.parse(readFileSync(t.path, "utf8")).connects.length, JSON.parse(before).connects.length);

    // Connects remember who made them; only a manager or its owner hands one on.
    const created = (id: string) => t.saved().connects.find((c: Json) => c.id === id).createdBy;
    await t.ask("PUT", "/connects/fresh", { bind: { runtime: "claude" } });
    assert.deepEqual(created("fresh"), { id: "owner@example.com", name: "Lin" });
    await t.ask("PUT", "/connects/fresh", { mode: "single-session" });
    assert.equal(created("fresh").id, "owner@example.com", "editing keeps the creator");
    await t.ask("PUT", "/connects/ds", { owner: { id: "Bob@Example.test", name: "Bob" } });
    assert.deepEqual(created("ds"), { id: "bob@example.test", name: "Bob" });
    assert.deepEqual(await t.ask("PUT", "/connects/ds", { owner: { id: "not an email" } }), [400, { error: "所属用户必须是邮箱地址" }]);
    assert.deepEqual(await t.ask("PUT", "/connects/ds", { owner: { id: "dev@example.com" } }, t.dev), [400, { error: "只有 workspace 的 owner、管理员或当前所属用户可以更改所属用户" }]);
    await t.ask("PUT", "/connects/mine", { bind: { runtime: "claude" } }, t.dev);
    assert.deepEqual(created("mine"), { id: "dev@example.com", name: "Lin" });
    assert.equal((await t.ask("PUT", "/connects/mine", { owner: { id: "local" } }, t.dev))[0], 200, "its owner hands it on");
    assert.deepEqual(created("mine"), { id: "local", name: "local" });
    for (const id of ["fresh", "mine"]) assert.equal((await t.ask("DELETE", `/connects/${id}`))[0], 200);

    // A single-session connect: woken without a mention, pointed at a new session titled, at one there, not at none;
    // its bound model and runtime reach the session; refused where no profile runs them.
    // (as the Node test's rig has it: no model bound, its Claude profile listing none)
    // (config.json changed through the station's own routes, never by hand beside its writers: what the station writes
    // as it goes, a connect's directory term after an edit, would put a hand edit back)
    assert.equal((await t.ask("PUT", "/profiles/cc", { models: [] }))[0], 200);
    assert.equal((await t.ask("PUT", "/connects/ds", { bind: { runtime: "claude", model: null } }))[0], 200);
    assert.equal(t.saved().connects[0].bind.model, undefined);
    assert.equal((await t.ask("PUT", "/connects/ds", { mode: "single-session", requireMention: false }))[0], 200);
    const single = await t.connectView("ds");
    assert.deepEqual([single.mode, single.requireMention], ["single-session", false]);
    const [bs, bound] = await t.ask("POST", "/connects/ds/session", { title: "night shift" });
    assert.equal(bs, 200, JSON.stringify(bound));
    assert.match(bound.session, /^ds:s-[0-9a-f]{8}$/);
    assert.equal((await t.connectView("ds")).session, bound.session);
    const row = (k: string) => rows<Json>(t.a.data, "SELECT title, model, effort, runtime, profile FROM sessions WHERE key = ?", k)[0];
    assert.equal(row(bound.session).title, "night shift");
    assert.deepEqual(await t.ask("POST", "/connects/ds/session", { session: "nope" }), [500, { error: "unknown session nope" }]);
    assert.deepEqual(await t.ask("POST", "/connects/ds/session", { session: bound.session }), [200, { session: bound.session }]);
    assert.equal(row(bound.session).model, null);
    assert.equal((await t.ask("PUT", "/connects/ds", { bind: { model: "deepseek-flash" } }))[0], 400, "no profile runs it: refused for both");
    assert.equal(t.saved().connects[0].bind.model, undefined);
    assert.equal((await t.ask("PUT", "/profiles/cc", { models: ["deepseek-flash"] }))[0], 200);
    const [changed, why] = await t.ask("PUT", "/connects/ds", { bind: { model: "deepseek-flash" } });
    assert.equal(changed, 200, JSON.stringify(why));
    assert.deepEqual([row(bound.session).model, row(bound.session).effort], ["deepseek-flash", null]);
    await t.ask("PUT", "/connects/ds", { requireMention: true });
    assert.equal(row(bound.session).model, "deepseek-flash", "an edit that leaves the model alone leaves the session's");
    const [moved, whyNot] = await t.ask("PUT", "/connects/ds", { bind: { runtime: "codex" } });
    assert.equal(moved, 200, JSON.stringify(whyNot));
    assert.deepEqual(t.saved().connects[0].bind, { runtime: "codex" });
    assert.deepEqual([row(bound.session).runtime, row(bound.session).model, row(bound.session).profile], ["codex", null, "cx"]);
    assert.equal((await t.ask("PUT", "/profiles/cc", { enabled: false }))[0], 200);
    assert.equal((await t.ask("PUT", "/connects/ds", { bind: { runtime: "claude" } }))[0], 400, "no profile runs it: refused for both");
    assert.equal(row(bound.session).runtime, "codex");
    await t.ask("PUT", "/connects/ds", { mode: "multi-session" });
    assert.equal((await t.connectView("ds")).requireMention, true, "multi-session always needs a mention");
    assert.deepEqual(await t.ask("POST", "/connects/ds/session", {}), [500, { error: "connect ds is not single-session" }]);
    assert.equal((await t.ask("PUT", "/profiles/cc", { enabled: true }))[0], 200);
    assert.equal((await t.ask("PUT", "/connects/ds", { bind: { runtime: "claude" } }))[0], 200);

    // A viewer says a Slack user is them, or not: each for themselves.
    assert.deepEqual((await t.ask("PUT", "/me/slack/U42"))[1].slackUsers, ["U42"]);
    assert.deepEqual((await t.ask("PUT", "/me/slack/U7", undefined, t.dev))[1].slackUsers, ["U7"]);
    assert.deepEqual((await t.overview()).slackUsers, ["U42"]);
    assert.deepEqual((await t.ask("DELETE", "/me/slack/U7", undefined, t.dev))[1].slackUsers, []);
    assert.equal((await t.ask("PUT", "/me/slack/U7/more"))[0], 404);

    // Tokens checked as given, blank ones as stored; the create-app link; reconnecting reads who the bot is again.
    const [vs, checked] = await t.ask("POST", "/slack/verify", { connect: "ds", appToken: " ", botToken: "" });
    assert.equal(vs, 200);
    assert.deepEqual(checked, { identity: { team: "Acme", teamId: "T1", url: "https://acme.slack.com/", botUserId: "UBOT", botName: "ember", botImage: "https://avatars.slack-edge.com/ember_72.png" }, errors: [] });
    assert.equal(t.fake.calls("apps.connections.open").at(-1)!.auth, "xapp-1-aaaaaaaaaaaa");
    assert.deepEqual((await t.ask("POST", "/slack/verify", { appToken: "nope", botToken: "nope" }))[1], { identity: null, errors: ["Bot Token 应以 xoxb- 开头", "App-Level Token 应以 xapp- 开头"] });
    const [mk, url] = await t.ask("GET", "/slack/create-app-url?name=%20ember%20");
    assert.equal(mk, 200);
    assert.equal(JSON.parse(decodeURIComponent(url.url.split("manifest_json=")[1])).display_information.name, "ember");
    assert.deepEqual(await t.ask("GET", "/slack/create-app-url?name=%20"), [400, { error: "name is required" }]);
    const authBefore = t.fake.calls("auth.test").length;
    bot(t.fake, { name: "ember renamed" });
    assert.deepEqual(await t.ask("POST", "/connects/ds/reconnect"), [200, { ok: true }]);
    await given("auth.test asked again", () => t.fake.calls("auth.test").length > authBefore || null, t.station.err);
    await given("the new name kept", () => t.saved().connects[0].slack.botName === "ember renamed" || null, t.station.err);

    // Configuration tokens added by their refresh token, with whose they are; removed by their own.
    bot(t.fake);
    assert.deepEqual(await t.ask("POST", "/slack/config-tokens", { refreshToken: "xoxe.xoxp-1-abc" }), [400, { error: "Refresh token 应以 xoxe- 开头（而非 xoxe.xoxp-）" }]);
    t.fake.answer("tooling.tokens.rotate", (x) => (x.params.refresh_token === "xoxe-1-good" ? { ok: true, token: "xoxe.xoxp-1-access", refresh_token: "xoxe-1-next", exp: 2_000_000_000, team_id: "T5" } : { ok: false, error: "invalid_refresh_token" }));
    t.fake.answer("team.info", { ok: true, team: { name: "Five", domain: "five", icon: { image_68: "https://img/five" } } });
    assert.deepEqual(await t.ask("POST", "/slack/config-tokens", { refreshToken: "xoxe-1-bad" }), [400, { error: "Slack 拒绝了此 token：tooling.tokens.rotate: invalid_refresh_token" }]);
    const [cs, added] = await t.ask("POST", "/slack/config-tokens", { refreshToken: " xoxe-1-good " });
    assert.equal(cs, 200, JSON.stringify(added));
    assert.equal(added.teamId, "T5");
    assert.deepEqual(added.overview.slackTeams, [{ teamId: "T5", name: "Five", owner: { team: "Five", teamDomain: "five", teamIcon: "https://img/five", user: "ember", email: null, image: null } }]);
    const kept = t.saved().slackConfigTokens[0];
    assert.deepEqual([kept.accessToken, kept.refreshToken, kept.expiresAt, kept.teamId, kept.by], ["xoxe.xoxp-1-access", "xoxe-1-next", 2_000_000_000_000, "T5", "owner@example.com"]);
    assert.deepEqual((await t.ask("DELETE", "/slack/config-tokens/T5", undefined, t.dev))[1].slackTeams, [], "another's is not theirs to remove");
    assert.equal(t.saved().slackConfigTokens.length, 1);
    assert.deepEqual((await t.ask("DELETE", "/slack/config-tokens/T5"))[1].slackTeams, []);
    assert.deepEqual(t.saved().slackConfigTokens, []);

    // A message the connect hears reaches its session: made by the Slack user, its thread under its Slack workspace, a
    // turn asked with its words.
    await given("ds's socket again", () => t.fake.sockets.filter((w) => w.readyState === w.OPEN).length >= 1 || null, t.station.err);
    t.fake.event("ev1", { type: "app_mention", channel: "C1", user: "U42", ts: "11.000001", thread_ts: "11.000001", text: "<@UBOT> hi" });
    await t.fake.until("acknowledged", () => t.fake.acks.some((x) => x.envelope_id === "ev1"));
    const made1 = await given("its session made", () => rows<Json>(t.a.data, "SELECT key, created_by FROM sessions WHERE key = ?", "ds:C1:11.000001")[0] ?? null, t.station.err);
    assert.equal(made1.created_by, "slack:ds:U42");
    assert.ok(rows<Json>(t.a.data, "SELECT id FROM threads WHERE surface = ? AND channel = 'C1' AND thread_ts = '11.000001'", "slack:T1").length === 1, "its thread under its Slack workspace");
    // (one process's first prompt: the fake agent answering it, its turns after it are the station's own going on)
    const prompt = await given("a turn", () => { const f = readdirSync(t.out).filter((n) => n.startsWith("prompt-") && n.endsWith("-1.json")); return f.length === 1 ? readFileSync(join(t.out, f[0]!), "utf8") : null; }, () => `out=${JSON.stringify(readdirSync(t.out))} started=${(() => { try { return readFileSync(join(t.out, "started"), "utf8"); } catch { return ""; } })()} ${t.station.err()}`);
    assert.equal(readdirSync(t.out).filter((n) => n.startsWith("prompt-") && n.endsWith("-1.json")).length, 1, "one process asked");
    assert.match(prompt, /hi/);

    // A station in several workspaces: a connect is the workspace's it was added in, and nobody else's.
    const [ts, ta] = await t.ask("PUT", "/connects/theirs", { bind: { runtime: "claude" } }, t.cy);
    assert.equal(ts, 200, JSON.stringify(ta));
    assert.equal(t.saved().connects.find((c: Json) => c.id === "theirs").workspace, "w2");
    assert.equal(t.saved().connects.find((c: Json) => c.id === "ds").workspace, undefined);
    assert.deepEqual(await t.ask("PUT", "/connects/ds", { enabled: false }, t.cy), [404, { error: "unknown connect ds" }]);
    assert.deepEqual(await t.ask("DELETE", "/connects/ds", undefined, t.cy), [404, { error: "unknown connect ds" }]);
    assert.deepEqual(await t.ask("DELETE", "/connects/theirs"), [404, { error: "unknown connect theirs" }]);
    assert.deepEqual(await t.ask("POST", "/connects/theirs/reconnect"), [404, { error: "unknown connect theirs" }]);
    assert.equal((await t.ask("PUT", "/connects/theirs", { enabled: false }, t.cy))[0], 200);
    assert.equal(t.saved().connects.find((c: Json) => c.id === "theirs").workspace, "w2");
    assert.equal((await t.ask("DELETE", "/connects/theirs", undefined, t.cy))[0], 200);
    assert.deepEqual(t.saved().connects.map((c: Json) => c.id), ["ds"]);

    // A new Slack connect named as a Feishu connect takes another id: the Feishu one stays.
    const feishu = { appId: "cli_a", appSecret: "secret", domain: "lark", botName: "ember" };
    assert.equal((await t.ask("PUT", "/connects/ember", { kind: "feishu", mode: "multi-session", bind: { runtime: "claude" }, feishu, enabled: false }))[0], 200);
    bot(t.fake, { name: "ember" });
    const [fs1, fm] = await t.ask("POST", "/connects", { bind: { runtime: "codex" }, slack: { appToken: "xapp-2-x", botToken: "xoxb-2-y" } });
    assert.equal(fs1, 200, JSON.stringify(fm));
    assert.equal(fm.id, "ember-2");
    const keptF = t.saved().connects.find((c: Json) => c.id === "ember");
    assert.deepEqual([keptF.kind, keptF.feishu], ["feishu", feishu]);

    // Taken out of its workspace (the plane closing its presence socket as removed, 4004), none of its connects is
    // connected: every Slack socket closed (connects/part.ts `left`: stopAll).
    await given("connected before it leaves", () => t.fake.sockets.some((w) => w.readyState === w.OPEN) || null, t.station.err);
    t.p.remove();
    await given("cloud.json says removed", () => typeof JSON.parse(readFileSync(join(t.a.data, "mesh", "cloud.json"), "utf8")).removed_at === "number" || null, t.station.err);
    await given("every connection stopped out of the workspace", () => t.fake.sockets.every((w) => w.readyState === w.CLOSED) || null, async () => `${t.fake.sockets.map((w) => w.readyState)} ${t.station.err()}`);
  } finally {
    await t.close();
  }
});

test("blackbox HTTP: Slack apps through Slack's stand-in: made and installed by OAuth, edited by manifest, looked up by bot token, and the Slack people listed", { skip, timeout: 85000 }, async () => {
  // Made on the station, installed through Slack's OAuth via still.fail cloud's page, its bot token taken by the station.
  {
    const s = await slackRig({ tokens: [configToken("T1", "Acme", "owner@example.com"), configToken("T2", "Other", "owner@example.com"), configToken("T3", "Theirs", "bob@example.com")] });
    try {
      s.fake.answer("apps.manifest.create", { ok: true, app_id: "A0NEW", credentials: { client_id: "C1", client_secret: "S1" } });
      s.fake.answer("oauth.v2.access", { ok: true, access_token: "xoxb-installed", team: { name: "Acme" } });
      const overview0 = await s.overview();
      assert.deepEqual(overview0.slackTeams, [configToken("T1", "Acme", "x"), configToken("T2", "Other", "x")].map((x) => ({ teamId: x.teamId, name: x.owner.team, owner: x.owner })));
      assert.ok(!JSON.stringify(overview0).includes("xoxe"));
      assert.equal((await s.ask("POST", "/slack/apps", { settings: { name: "ember" } }))[0], 400, "which workspace, when there are several");
      const [status, made] = await s.ask("POST", "/slack/apps", { team: "T2", settings: { name: "Helper", description: "Hi", groups: { dm: false } } });
      assert.equal(status, 200, JSON.stringify(made));
      assert.deepEqual(made, { appId: "A0NEW", iconError: null });
      const sent = s.fake.calls("apps.manifest.create")[0]!;
      assert.equal(sent.auth, "xoxe.xoxp-T2", "made with the viewer's token of the workspace chosen");
      assert.equal((await s.ask("POST", "/slack/apps", { team: "T3", settings: { name: "x" } }))[0], 400, "not with another's token");
      const manifest = JSON.parse(sent.params.manifest!);
      assert.deepEqual([manifest.display_information.name, manifest.display_information.description], ["Helper", "Hi"]);
      assert.deepEqual(manifest.oauth_config.redirect_urls, [`${s.p.origin}/slack/installed`]);
      const waiting = (await s.overview()).slackApps;
      const install: string = waiting[0].install;
      const query = Object.fromEntries(new URLSearchParams(install.split("?")[1]));
      assert.equal(query.scope, manifest.oauth_config.scopes.bot.join(","));
      assert.ok(!query.scope!.split(",").includes("im:write"));
      assert.deepEqual([query.client_id, query.redirect_uri], ["C1", `${s.p.origin}/slack/installed`]);
      assert.match(query.state!, new RegExp(`^w1/${s.a.id}~[0-9a-f]{32}$`));
      assert.equal(waiting.length, 1);
      const w = waiting[0];
      assert.deepEqual([w.appId, w.name, w.teamId, w.team, w.install, w.installed], ["A0NEW", "Helper", "T2", "Other", install, false]);
      assert.equal(w.links.install, "https://app.slack.com/app-settings/T2/A0NEW/install-on-team");
      assert.ok(!JSON.stringify(waiting).includes("S1"), "its secret stays on the station");
      assert.equal(s.saved().slackApps[0].appId, "A0NEW");
      assert.equal((await s.ask("POST", "/slack/installs", { code: "c", state: "w1/x~other" }))[0], 400, "only an install this station began");
      assert.deepEqual(await s.ask("POST", "/slack/installs", { code: "the-code", state: w.state }), [200, { team: "Acme" }]);
      const exchanged = s.fake.calls("oauth.v2.access")[0]!.params;
      assert.deepEqual([exchanged.code, exchanged.client_secret, exchanged.redirect_uri], ["the-code", "S1", `${s.p.origin}/slack/installed`]);
      const ov = await s.overview();
      assert.deepEqual([ov.slackApps[0].installed, ov.slackApps[0].installedTeam], [true, "Acme"]);
      assert.ok(!JSON.stringify(ov).includes("xoxb-installed"), "the token stays on the station");
      assert.equal(manifest.settings.socket_mode_enabled, false);
      assert.equal(manifest.settings.event_subscriptions, undefined);
      const api = appApi(s.fake, manifest);
      bot(s.fake, { user: "UHELP", teamId: "T2", team: "Other", name: "helper", botId: "BHELP" });
      const [cs, connected] = await s.ask("POST", "/connects", { kind: "slack", mode: "multi-session", bind: { runtime: "claude" }, slack: { appToken: "xapp-1-new", install: w.state } });
      assert.equal(cs, 200, JSON.stringify(connected));
      assert.equal(connected.id, "helper");
      // (ds's own app is brought up to date as its socket comes up, with T1's token: that one is its own)
      const exports = s.fake.calls("apps.manifest.export").filter((x) => x.params.app_id === "A0NEW");
      assert.ok(exports.length >= 1 && exports.every((x) => x.auth === "xoxe.xoxp-T2"), `its manifest changed with its maker's token: ${JSON.stringify(exports.map((x) => x.auth))}`);
      const turnedOn = api.updates.at(-1);
      assert.equal(turnedOn.settings.socket_mode_enabled, true);
      assert.ok(turnedOn.settings.event_subscriptions.bot_events.includes("app_mention"));
      assert.deepEqual((await s.overview()).slackApps, [], "connected: no longer waiting");
      const helper = s.saved().connects.find((c: Json) => c.id === "helper");
      assert.deepEqual(helper.slack, { appToken: "xapp-1-new", botToken: "xoxb-installed", appId: "A0NEW", team: { id: "T2", name: "Other" }, botName: "helper", botImage: "https://avatars.slack-edge.com/ember_72.png" });
      assert.deepEqual(helper.createdBy, { id: "owner@example.com", name: "Lin" });
      assert.ok(connected.overview.connects.some((c: Json) => c.id === "helper"), "answered with the overview");
      await given("helper connected", async () => (await s.connectView("helper"))?.connection?.state === "connected" || null, s.station.err);
      await s.ask("POST", "/slack/apps", { team: "T2", settings: { name: "Helper" } });
      // (one Bob made in his own workspace)
      s.fake.answer("apps.manifest.create", { ok: true, app_id: "A0BOB", credentials: { client_id: "CB", client_secret: "SB" } });
      assert.equal((await s.ask("POST", "/slack/apps", { team: "T3", settings: { name: "Bob's" } }, s.bob))[0], 200);
      assert.deepEqual((await s.overview()).slackApps.map((a: Json) => a.appId), ["A0NEW"]);
      assert.deepEqual(await s.ask("DELETE", "/slack/apps/A0BOB"), [404, { error: "app 不存在" }]);
      assert.equal((await s.ask("DELETE", "/slack/apps/A0NEW"))[0], 200);
      assert.deepEqual((await s.overview()).slackApps, []);
    } finally {
      await s.close();
    }
  }

  // A connect's app edited through its manifest; new permissions need approval in Slack; the Slack people listed.
  {
    const t = await slackRig({ teamId: "T0", tokens: [configToken("T0", "Acme", "owner@example.com")] });
    try {
      const api = appApi(t.fake);
      const app = await t.get("/connects/ds/slack-app");
      assert.deepEqual([app.state, app.settings.name, app.appId], ["ok", "ember", "A0DS"]);
      assert.equal(app.links.install, "https://app.slack.com/app-settings/T0/A0DS/install-on-team");
      assert.equal(app.groups.length, 16);
      assert.deepEqual((await t.get("/connects/ds/slack-app", t.dev)).state, "no_config_token");
      const renamed = (await t.ask("PUT", "/connects/ds/slack-app", { name: "ember-ds", description: "DS agent" }))[1];
      assert.equal(renamed.permissionsUpdated, false);
      assert.equal(renamed.iconError, null);
      assert.equal(api.manifest.display_information.name, "ember-ds");
      const fewer = (await t.ask("PUT", "/connects/ds/slack-app", { groups: { files: false }, icon: "data:image/png;base64,AAAA" }))[1];
      assert.equal(fewer.permissionsUpdated, true);
      assert.ok(String(fewer.iconError).includes("API 创建"), fewer.iconError);
      assert.equal(t.fake.calls("apps.icon.set")[0]!.params.app_id, "A0DS");
      assert.deepEqual(await t.ask("PUT", "/connects/ds/slack-app", { backgroundColor: "red" }), [400, { error: "背景色格式应为 #RRGGBB" }]);
      assert.deepEqual(await t.ask("PUT", "/connects/ds/slack-app", { name: "  " }), [400, { error: "名称不能为空" }]);
      t.fake.answer("apps.manifest.validate", { ok: false, error: "invalid_manifest", errors: [{ pointer: "/x", message: "bad" }] });
      assert.deepEqual(await t.ask("PUT", "/connects/ds/slack-app", { description: "x" }), [400, { error: "Slack 拒绝了此次修改：manifest 无效：/x bad" }]);
      await t.ask("PUT", "/connects/ds", { slack: { botToken: "xoxb-new-token-123" } });
      assert.equal(t.saved().connects[0].slack.appId, "A0DS");
      assert.equal(t.saved().connects[0].slack.botToken, "xoxb-new-token-123");
      assert.deepEqual(await t.ask("GET", "/connects/nope/slack-app"), [404, { error: "unknown connect nope" }]);

      t.fake.answer("users.list", (seen) =>
        seen.params.cursor === undefined
          ? { ok: true, members: [
              { id: "U1", profile: { real_name: "Ada", email: "Ada@Example.test", image_72: "https://img/ada" } },
              { id: "U2", is_bot: true, profile: { real_name: "Bot", email: "bot@example.test" } },
              { id: "U3", deleted: true, profile: { real_name: "Gone", email: "gone@example.test" } },
            ], response_metadata: { next_cursor: "more" } }
          : { ok: true, members: [
              { id: "U4", is_restricted: true, profile: { real_name: "Guest", email: "guest@example.test" } },
              { id: "U5", profile: { real_name: "No email" } },
              { id: "USLACKBOT", profile: { real_name: "Slackbot", email: "slackbot@example.test" } },
              { id: "U6", profile: { real_name: "Ada again", email: "ada@example.test" } },
            ] });
      const [ps, body] = await t.ask("GET", "/slack/people");
      assert.equal(ps, 200);
      assert.deepEqual(body.people.map((x: Json) => [x.email, x.name, x.guest, x.team]), [["ada@example.test", "Ada", false, "Acme"], ["guest@example.test", "Guest", true, "Acme"]]);
      assert.equal(body.people[0].image, "https://img/ada");
      assert.deepEqual(t.fake.calls("users.list").map((c) => c.params), [{ limit: "200" }, { limit: "200", cursor: "more" }]);
      assert.deepEqual(body.errors, []);
      t.fake.answer("users.list", { ok: false, error: "missing_scope" });
      assert.deepEqual((await t.get("/slack/people")).errors, ["ember：slack users.list: missing_scope"]);
    } finally {
      await t.close();
    }
  }

  // A connect's app looked up by its bot token, made for it when it has none, said when its token no longer works.
  {
    const t = await slackRig({ tokens: [configToken("T5", "Five", "owner@example.com")] });
    try {
      t.fake.answer("bots.info", (x) => (x.auth === "xoxb-gone" ? { ok: false, error: "invalid_auth" } : { ok: true, bot: { app_id: "A0LEARNED" } }));
      await t.ask("PUT", "/connects/lookup", { bind: { runtime: "claude" }, slack: { appToken: "xapp-5", botToken: "xoxb-5" } });
      assert.deepEqual(await t.ask("POST", "/connects/lookup/slack-app", {}), [400, { error: "此连接已有 Slack app" }]);
      assert.ok(t.fake.calls("bots.info").length >= 1);
      assert.ok(t.fake.calls("bots.info").filter((x) => x.auth !== "xoxb-bbbbbbbbbbbb").every((x) => x.auth === "xoxb-5"));
      await t.ask("PUT", "/connects/gone", { bind: { runtime: "claude" }, slack: { appToken: "xapp-6", botToken: "xoxb-gone" } });
      const gone = await t.get("/connects/gone/slack-app");
      assert.deepEqual([gone.state, gone.appId, gone.error], ["no_app", null, "配置 token 无效，请重新填写"]);
      await t.ask("PUT", "/connects/fresh", { bind: { runtime: "claude" } });
      assert.deepEqual((await t.get("/connects/fresh/slack-app")).state, "no_app");
      t.fake.answer("apps.manifest.create", { ok: true, app_id: "A0FRESH", credentials: { client_id: "c", client_secret: "s" } });
      const [status, made] = await t.ask("POST", "/connects/fresh/slack-app", { name: " Fresh " });
      assert.equal(status, 200, JSON.stringify(made));
      assert.deepEqual(made, { appId: "A0FRESH", links: { settings: "https://app.slack.com/app-settings/T5/A0FRESH", install: "https://app.slack.com/app-settings/T5/A0FRESH/install-on-team", appToken: "https://app.slack.com/app-settings/T5/A0FRESH/socket-mode", oauth: "https://app.slack.com/app-settings/T5/A0FRESH/oauth" } });
      assert.equal(JSON.parse(t.fake.calls("apps.manifest.create")[0]!.params.manifest!).display_information.name, "Fresh");
      assert.equal(t.saved().connects.find((c: Json) => c.id === "fresh").slack.appId, "A0FRESH");
      assert.equal((await t.ask("PUT", "/connects/fresh/slack-app", { name: "x" }, t.dev))[0], 400, "with no token of their own, Slack is not asked");
      assert.deepEqual(await t.ask("POST", "/connects/fresh/slack-app", {}, t.dev), [400, { error: "此连接已有 Slack app" }]);
      await t.ask("PUT", "/connects/other", { bind: { runtime: "claude" } });
      assert.deepEqual(await t.ask("POST", "/connects/other/slack-app", {}, t.dev), [400, { error: "尚未添加 Slack App 配置 token" }]);
    } finally {
      await t.close();
    }
  }
});
