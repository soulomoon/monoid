// Black-box HTTP member-door parity tests (Batch 10): profile pace, fusion, priorities & quota/check routes
// (corresponds to station/test/accounts-quota.test.ts: GET /profiles/pace, GET /profiles/:id/fusion,
// PUT /profiles/priorities, POST /profiles/:id/{check,quota,reset-quota,move,share}, DELETE /profiles/:id,
// RBAC, validation & 404) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /profiles/{pace,:id/fusion,priorities,:id/check,:id/quota,:id/reset-quota,:id/share} enforce RBAC, validation & 404", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "anthropic-api", key: "sk-ant-fixture-key-2" }, models: ["claude-opus-5-5"] },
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
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. GET /profiles/pace & GET /profiles/cc/fusion succeed for owner & viewer; unknown profile -> 404.
    assert.equal((await ask(homeOwner, "GET", "/profiles/pace")).status, 200);
    assert.equal((await ask(homeViewer, "GET", "/profiles/pace")).status, 200);
    assert.equal((await ask(homeOwner, "GET", "/profiles/cc/fusion")).status, 200);
    assert.equal((await ask(homeOwner, "GET", "/profiles/no-such/fusion")).status, 404);

    // 2. PUT /profiles/priorities: viewer -> 403, invalid payloads -> 400, unknown profile -> 404, owner persists priorities in config.json.
    const validPrio = { priorities: { cc: 1, cc2: 2 } };
    assert.equal((await ask(homeViewer, "PUT", "/profiles/priorities", validPrio)).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", {})).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", { priorities: { cc: -1 } })).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/priorities", { priorities: { "no-such": 1 } })).status, 404);
    const prio = await ask(homeOwner, "PUT", "/profiles/priorities", validPrio);
    assert.equal(prio.status, 200, prio.text);
    const cfgAfter = readJson(join(a.data, "config.json"));
    assert.equal(cfgAfter?.profiles?.find((x: any) => x.id === "cc")?.priority, 1, JSON.stringify(cfgAfter));
    assert.equal(cfgAfter?.profiles?.find((x: any) => x.id === "cc2")?.priority, 2, JSON.stringify(cfgAfter));

    // 3. Unknown profile actions return 404 for owner, and viewer/member get 403.
    for (const act of ["check", "quota", "reset-quota", "share", "move"]) {
      assert.equal((await ask(homeViewer, "POST", `/profiles/no-such/${act}`, {})).status, 403, `viewer ${act}`);
      const r = await ask(homeOwner, "POST", `/profiles/no-such/${act}`, {});
      assert.ok(r.status === 404 || r.status === 400, `owner /profiles/no-such/${act}: ${r.status} ${r.text}`);
    }

    // 4. DELETE /profiles/:id: viewer 403, unknown 404, deleting cc2 succeeds and second delete returns 404.
    assert.equal((await ask(homeViewer, "DELETE", "/profiles/cc2")).status, 403);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/no-such")).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/cc2")).status, 200);
    assert.equal((await ask(joinedOwner, "DELETE", "/profiles/cc2")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: live quota probes across Claude OAuth (with 401 token refresh), MiniMax, GLM & Codex
  {
    let claudeRefreshCalls = 0;
    let claudeUsageHits = 0;
    const resetIso = new Date(Date.now() + 3_600_000).toISOString();
    const resetWeekIso = new Date(Date.now() + 86_400_000 * 3).toISOString();
    const mockServer = createServer((req, res) => {
      const url = req.url ?? "";
      const auth = String(req.headers.authorization ?? "");
      if (url.startsWith("/api/oauth/usage")) {
        claudeUsageHits++;
        if (auth === "Bearer expired-access-token") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { type: "authentication_error", message: "token expired" } }));
          return;
        }
        if (auth === "Bearer refreshed-access-token") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            five_hour: { utilization: 25, resets_at: resetIso },
            seven_day: { utilization: 40, resets_at: resetWeekIso },
            extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1200 },
          }));
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (url.startsWith("/v1/oauth/token")) {
        claudeRefreshCalls++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          access_token: "refreshed-access-token",
          refresh_token: "refreshed-refresh-token",
          expires_in: 7200,
        }));
        return;
      }
      if (url.startsWith("/minimax/remains")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          base_resp: { status_code: 0, status_msg: "success" },
          model_remains: [{
            model_name: "general",
            current_interval_remaining_percent: 80,
            start_time: Date.now() - 3_600_000,
            end_time: Date.now() + 14_400_000,
          }],
        }));
        return;
      }
      if (url.startsWith("/glm/limit")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 200,
          success: true,
          data: {
            limits: [{
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 35,
              nextResetTime: Date.now() + 3_600_000,
            }],
          },
        }));
        return;
      }
      if (url.startsWith("/backend-api/wham/usage")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600 },
            secondary_window: { used_percent: 42, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 86400 * 3 },
          },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const mockOrigin = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [
        { id: "cc-oauth", name: "Claude OAuth", runtime: "claude", home: "homes/cc-oauth", access: { kind: "subscription" } },
        { id: "mm-plan", name: "MiniMax", home: "homes/mm-plan", access: { kind: "api-provider", provider: "minimax-cn", key: "sk-cp-minimax-token-plan-key" } },
        { id: "glm-plan", name: "GLM", home: "homes/glm-plan", access: { kind: "api-provider", provider: "zai-coding-cn", key: "glm-coding-key" } },
        { id: "cx-sub", name: "Codex Sub", runtime: "codex", home: "homes/cx-sub", access: { kind: "subscription" } },
      ],
    });
    mkdirSync(join(a.data, "homes/cc-oauth"), { recursive: true });
    writeFileSync(
      join(a.data, "homes/cc-oauth/.credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "expired-access-token",
          refreshToken: "initial-refresh-token",
          expiresAt: Date.now() + 3_600_000,
          scopes: ["user:inference", "user:profile"],
        },
      }),
    );
    mkdirSync(join(a.data, "homes/cx-sub"), { recursive: true });
    writeFileSync(
      join(a.data, "homes/cx-sub/auth.json"),
      JSON.stringify({ tokens: { access_token: "codex-access-tok", account_id: "acct-1" } }),
    );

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
      STILLFAIL_ANTHROPIC_API: mockOrigin,
      STILLFAIL_CLAUDE_TOKEN_URL: `${mockOrigin}/v1/oauth/token`,
      STILLFAIL_MINIMAX_QUOTA_URL: `${mockOrigin}/minimax/remains`,
      STILLFAIL_GLM_QUOTA_URL: `${mockOrigin}/glm/limit`,
      STILLFAIL_CHATGPT_API: mockOrigin,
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

      const ask = async (method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const r = await adminRaw(owner.conn, method, path, {
          "content-type": "application/json",
          "stillfail-lang": "en",
          ...(bytes ? { "content-length": String(bytes.length) } : {}),
        }, bytes);
        const text = r.body.toString("utf8");
        let json: any = null;
        try { json = JSON.parse(text); } catch {}
        return { status: r.status, text, json };
      };

      // 1. Concurrent Claude OAuth quota reads on early 401 -> refresh token ONCE under lock -> retry /api/oauth/usage -> BOTH callers receive state=ok + 25% window.
      const [qCc1, qCc2] = await Promise.all([
        ask("POST", "/profiles/cc-oauth/quota", {}),
        ask("POST", "/profiles/cc-oauth/quota", {}),
      ]);
      for (const [idx, q] of [qCc1, qCc2].entries()) {
        assert.equal(q.status, 200, `caller ${idx}: ${q.text}`);
        const body = q.json?.quota ?? q.json;
        assert.equal(body?.state, "ok", `caller ${idx} must return state=ok: ${q.text}`);
        assert.ok(Array.isArray(body?.windows) && body.windows.length >= 2, `caller ${idx} windows: ${q.text}`);
        const pct = body.windows[0]?.usedPercent ?? body.windows[0]?.usedPct;
        assert.equal(pct, 25, `caller ${idx} must return 25% 5h window: ${q.text}`);
      }
      assert.equal(claudeRefreshCalls, 1, `parallel quota reads must renew token exactly once, got ${claudeRefreshCalls}`);
      assert.ok(claudeUsageHits >= 2, "expected retry of /api/oauth/usage after refresh");
      const updatedCreds = JSON.parse(readFileSync(join(a.data, "homes/cc-oauth/.credentials.json"), "utf8"));
      assert.equal(updatedCreds.claudeAiOauth?.accessToken, "refreshed-access-token");
      assert.equal(updatedCreds.claudeAiOauth?.refreshToken, "refreshed-refresh-token");

      // 2. MiniMax Token Plan quota probe: remaining 80% => usedPercent must be exactly 20 (not 80).
      const qMm = await ask("POST", "/profiles/mm-plan/quota", {});
      assert.equal(qMm.status, 200, qMm.text);
      const mmQuota = qMm.json?.quota ?? qMm.json;
      assert.equal(mmQuota?.state, "ok", qMm.text);
      assert.ok(Array.isArray(mmQuota?.windows) && mmQuota.windows.length >= 1, qMm.text);
      const mmUsed = mmQuota.windows[0]?.usedPercent ?? mmQuota.windows[0]?.usedPct;
      assert.equal(mmUsed, 20, `MiniMax remaining 80% must map to usedPercent=20, got ${qMm.text}`);

      // 3. GLM Coding Plan quota probe: percentage 35 => usedPercent must be exactly 35.
      const qGlm = await ask("POST", "/profiles/glm-plan/quota", {});
      assert.equal(qGlm.status, 200, qGlm.text);
      const glmQuota = qGlm.json?.quota ?? qGlm.json;
      assert.equal(glmQuota?.state, "ok", qGlm.text);
      assert.ok(Array.isArray(glmQuota?.windows) && glmQuota.windows.length >= 1, qGlm.text);
      const glmUsed = glmQuota.windows[0]?.usedPercent ?? glmQuota.windows[0]?.usedPct;
      assert.equal(glmUsed, 35, `GLM percentage 35 must map to usedPercent=35, got ${qGlm.text}`);

      // 4. Codex subscription quota probe: primary 18%, secondary 42%.
      const qCx = await ask("POST", "/profiles/cx-sub/quota", {});
      assert.equal(qCx.status, 200, qCx.text);
      const cxQuota = qCx.json?.quota ?? qCx.json;
      assert.equal(cxQuota?.state, "ok", qCx.text);
      assert.ok(Array.isArray(cxQuota?.windows) && cxQuota.windows.length >= 2, qCx.text);
      assert.equal(cxQuota.windows[0]?.usedPercent ?? cxQuota.windows[0]?.usedPct, 18, qCx.text);
      assert.equal(cxQuota.windows[1]?.usedPercent ?? cxQuota.windows[1]?.usedPct, 42, qCx.text);
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      mockServer.closeAllConnections();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  }
});
