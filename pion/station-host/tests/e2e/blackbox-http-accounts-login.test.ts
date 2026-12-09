// Black-box HTTP member-door parity tests: profile login-token & claude-token routes
// (corresponds to station/test/accounts-login.test.ts: POST /profiles/:id/login-token and
// POST /profiles/claude-token enforce manager-only RBAC, validate non-empty tokens & profile
// existence, reject unsupported runtimes/kinds cleanly, and isolate cross-workspace access)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /profiles/:id/login-token & /profiles/claude-token enforce RBAC, validation & 404", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc-sub", name: "Claude Sub", runtime: "claude", home: "homes/cc-sub", access: { kind: "subscription" } },
      { id: "cc-api", name: "Claude API", runtime: "claude", home: "homes/cc-api", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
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
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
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

    // 1. RBAC: read-only viewer refused 403 on login-token and claude-token routes.
    assert.equal((await ask(viewer, "POST", "/profiles/cc-sub/login-token", { token: "sk-ant-oat01-abc" })).status, 403);
    assert.equal((await ask(viewer, "POST", "/profiles/claude-token", { token: "sk-ant-oat01-abc" })).status, 403);
    // Non-owner member cannot update an unowned/manager profile's login-token with an invalid token (400/403).
    const rMem = await ask(member, "POST", "/profiles/cc-sub/login-token", { token: "sk-ant-oat01-abc" });
    assert.ok(rMem.status === 400 || rMem.status === 403, rMem.text);

    // 2. Validation: empty token, malformed JSON, unknown profile -> 400/404.
    assert.equal((await ask(owner, "POST", "/profiles/cc-sub/login-token", { token: "" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/cc-sub/login-token", "{bad")).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/nonexistent/login-token", { token: "sk-ant-oat01-abc" })).status, 404);
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/claude-token", { token: "not-a-setup-token" })).status, 400);

    // 3. Non-subscription profile (anthropic-api) refuses login-token with 400.
    const rApi = await ask(owner, "POST", "/profiles/cc-api/login-token", { token: "sk-ant-oat01-abc" });
    assert.equal(rApi.status, 400, rApi.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: POST /logins device-code OAuth lifecycle, cross-workspace isolation & DELETE /logins/:id cancel
  {
    let allowToken = false;
    let deviceCodeHits = 0;
    let accessTokenHits = 0;
    const oauthServer = createServer((req, res) => {
      const url = req.url ?? "";
      if (url === "/login/device/code") {
        deviceCodeHits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          device_code: `dev-code-${deviceCodeHits}`,
          user_code: `ABCD-${1000 + deviceCodeHits}`,
          verification_uri: "https://github.com/login/device",
          expires_in: 900,
          interval: 1,
        }));
        return;
      }
      if (url === "/login/oauth/access_token") {
        accessTokenHits++;
        res.writeHead(200, { "content-type": "application/json" });
        if (!allowToken) {
          res.end(JSON.stringify({ error: "authorization_pending" }));
        } else {
          res.end(JSON.stringify({ access_token: "ghu_copilot_test_token_12345", token_type: "bearer", scope: "read:user" }));
        }
        return;
      }
      if (url === "/copilot_internal/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ copilot_plan: "pro", login: "octocat" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => oauthServer.listen(0, "127.0.0.1", r));
    const oauthOrigin = `http://127.0.0.1:${(oauthServer.address() as AddressInfo).port}`;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [
        { id: "cc-api", name: "Claude API", runtime: "claude", home: "homes/cc-api", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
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

    const env = {
      PATH: binOf("a-reply"),
      FAKE_OUT: fresh("out"),
      FAKE_STATION: "a",
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_COPILOT_DEVICE_CODE_URL: `${oauthOrigin}/login/device/code`,
      STILLFAIL_COPILOT_ACCESS_TOKEN_URL: `${oauthOrigin}/login/oauth/access_token`,
      STILLFAIL_COPILOT_USER_URL: `${oauthOrigin}/copilot_internal/user`,
    };
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

    const station = await launch(a.data, a.app, env);
    const eps = [await bound(), await bound(), await bound()];
    try {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const at = `127.0.0.1:${port}`;
      const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
      const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
      assert.ok(owner.helloReply.ok && viewer.helloReply.ok && w2Owner.helloReply.ok);

      const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

      // 1. Viewer refused 403 on POST /logins; POST /profiles/:id/login on API key profile returns 400 and unknown returns 404.
      assert.equal((await ask(viewer, "POST", "/logins", { runtime: "copilot" })).status, 403);
      assert.equal((await ask(owner, "POST", "/profiles/cc-api/login", {})).status, 400);
      assert.equal((await ask(owner, "POST", "/profiles/no-such/login", {})).status, 404);

      // 2. Start Copilot device-code login -> pending, relays device code, cross-workspace DELETE refused 404, owner DELETE cancels cleanly.
      const started1 = await ask(owner, "POST", "/logins", { runtime: "copilot" });
      assert.equal(started1.status, 200, started1.text);
      const loginId1 = started1.json?.id as string;
      assert.ok(typeof loginId1 === "string" && loginId1.length > 0, started1.text);
      assert.equal((await ask(w2Owner, "DELETE", `/logins/${encodeURIComponent(loginId1)}`)).status, 404, "cross-workspace must not cancel w1 login");
      const cancelled = await ask(owner, "DELETE", `/logins/${encodeURIComponent(loginId1)}`);
      assert.equal(cancelled.status, 200, cancelled.text);

      // 3. Start second Copilot login with token approval -> completes and creates copilot subscription profile in GET /overview.
      allowToken = true;
      const started2 = await ask(owner, "POST", "/logins", { runtime: "copilot" });
      assert.equal(started2.status, 200, started2.text);
      await given("copilot profile created after device-code approval", async () => {
        const cfg = readJson(join(a.data, "config.json"));
        return (cfg?.profiles ?? []).some((x: any) => x.runtime === "copilot");
      }, async () => {
        const ov = await ask(owner, "GET", "/overview");
        const cfg = readJson(join(a.data, "config.json"));
        return `deviceCodeHits=${deviceCodeHits} accessTokenHits=${accessTokenHits} cfgProfiles=${JSON.stringify((cfg?.profiles ?? []).map((x: any) => x.id))} ovKeys=${JSON.stringify(Object.keys(ov.json ?? {}))} loginJobs=${JSON.stringify(ov.json?.loginJobs ?? ov.json?.logins)} err=${station.err()}`;
      }, 5000);
      const copilotProf = readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.runtime === "copilot");
      assert.ok(copilotProf, "copilot profile must exist in config.json");
      assert.equal(readFileSync(join(a.data, copilotProf.home, "copilot/github-token"), "utf8").trim(), "ghu_copilot_test_token_12345");
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      oauthServer.closeAllConnections();
      await new Promise<void>((r) => oauthServer.close(() => r()));
    }
  }
});
