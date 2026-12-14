// Black-box HTTP member-door parity tests (Batch 10): profile pace, fusion, priorities & quota/check routes
// (corresponds to station/test/accounts-quota.test.ts: GET /profiles/pace, GET /profiles/:id/fusion,
// PUT /profiles/priorities, POST /profiles/:id/{check,quota,reset-quota,move,share}, DELETE /profiles/:id,
// RBAC, validation & 404) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

// The cases of a station each run in two lanes from the start (one after another within a lane), each case's test
// awaiting its own: they share nothing, and one after another they would pass the suite's time (blackbox-http-rig-
// requests.test.ts's lanes). Antigravity and Kiro's, which waits out a renewal's deadline, has a lane of its own, as
// the handed logins' chats have.
const lanes: Record<"A" | "B" | "C", Promise<unknown>> = { A: Promise.resolve(), B: Promise.resolve(), C: Promise.resolve() };
const inLane = (l: "A" | "B" | "C") => (body: () => Promise<void>): Promise<void> => {
  if (skip) return Promise.resolve();
  const run = lanes[l].then(body);
  lanes[l] = run.catch(() => {});
  run.catch(() => {});
  return run;
};
const laneA = inLane("A");
const laneB = inLane("B");
const laneC = inLane("C");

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

    // 4. DELETE /profiles/:id: viewer 403, unknown 400 (Node's: accounts/index.ts deleteProfile throws in `save`, which
    //    refuses 400), deleting cc2 succeeds and a second delete is refused 400.
    assert.equal((await ask(homeViewer, "DELETE", "/profiles/cc2")).status, 403);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/no-such")).status, 400);
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/cc2")).status, 200);
    assert.equal((await ask(joinedOwner, "DELETE", "/profiles/cc2")).status, 400);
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

// An Antigravity CLI sign-in's allowance read by its own `agy -p /usage` in the profile's files, and a Kiro
// subscription's read from its own SQLite login at Kiro's API, renewed by its `kiro-cli` (accounts-quota.test.ts's agy
// and Kiro cases): one zh station, stand-in CLIs told what to do by files beside them.

const agyKiro = laneA(async () => {
  const ctl = fresh("ctl");
  const node = process.execPath;
  const fakeAgy = fileURLToPath(new URL("../../../../station/test/fake/agy.mjs", import.meta.url));
  const clis = fresh("clis");
  // (the stand-ins' own knobs from `ctl`, never the station's environment, which is what is looked at)
  writeFileSync(join(clis, "agy"), `#!/bin/sh\n[ -f ${ctl}/agy.env ] && . ${ctl}/agy.env\nexport FAKE_DUMP=${ctl}/agy.dump\nexec ${node} ${fakeAgy} "$@"\n`, { mode: 0o755 });
  writeFileSync(join(ctl, "kiro.mjs"), `
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const mode = (() => { try { return readFileSync(${JSON.stringify(join(ctl, "kiro.mode"))}, "utf8").trim(); } catch { return ""; } })();
appendFileSync(${JSON.stringify(join(ctl, "kiro.runs"))}, process.argv.slice(2).join(" ") + "\\n");
if (process.env.KIRO_DATA_DIR.includes("/k-slow/")) await new Promise((r) => setTimeout(r, 40_000));
if (mode === "rotate") {
  // (renewed under its lock as kiro-cli does: the station runs it beside itself, a check's and a quota's renewal of one
  // login at once, and two writers each giving up on the other's lock left the login unrenewed)
  const db = new DatabaseSync(join(process.env.KIRO_DATA_DIR, "data.sqlite3"), { timeout: 30_000 });
  db.exec("BEGIN IMMEDIATE");
  db.prepare("UPDATE auth_kv SET value = ? WHERE key = 'kirocli:social:token'").run(JSON.stringify({ access_token: "tok-refreshed", expires_at: "2099-01-01T00:00:00Z", profile_arn: "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK" }));
  db.exec("COMMIT");
  db.close();
}
process.stdout.write(JSON.stringify({ email: "user@example.com" }) + "\\n");
`);
  writeFileSync(join(clis, "kiro-cli"), `#!/bin/sh\nexec ${node} ${join(ctl, "kiro.mjs")} "$@"\n`, { mode: 0o755 });

  const okBody = {
    daysUntilReset: 0,
    nextDateReset: 1798761600.0,
    overageConfiguration: { overageStatus: "DISABLED" },
    subscriptionInfo: { subscriptionTitle: "KIRO STUDENT" },
    usageBreakdownList: [{ resourceType: "CREDIT", usageLimitWithPrecision: 1000.0, currentUsageWithPrecision: 33.54, nextDateReset: 1798761600.0, bonuses: [] }],
  };
  let kiroAnswer: (auth: string | undefined) => { status: number; body: unknown } = () => ({ status: 200, body: okBody });
  let slowAnswer: (auth: string | undefined) => { status: number; body: unknown } | null = () => null;
  const kiroAsked: { method: string; url: string; auth: string | undefined }[] = [];
  const kiroApi = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const auth = req.headers.authorization as string | undefined;
      kiroAsked.push({ method: req.method ?? "", url: req.url ?? "", auth });
      const r = slowAnswer(auth) ?? kiroAnswer(auth);
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => kiroApi.listen(0, "127.0.0.1", r));
  // Google's Cloud Code API, daily and production, for a `directQuota` profile.
  type GAsked = { url: string; body: any; ua: string | undefined };
  type GReply = { status: number; body: unknown } | "drop";
  const googleApi = (asked: GAsked[], route: () => (a: GAsked) => GReply) => createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const a: GAsked = { url: req.url ?? "", body: text === "" ? undefined : JSON.parse(text), ua: req.headers["user-agent"] as string | undefined };
      asked.push(a);
      const r = route()(a);
      if (r === "drop") return void req.socket.destroy();
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  const dailyAsked: GAsked[] = [];
  const prodAsked: GAsked[] = [];
  let dailyRoute: (a: GAsked) => GReply = () => ({ status: 404, body: {} });
  let prodRoute: (a: GAsked) => GReply = () => ({ status: 404, body: {} });
  const dailyApi = googleApi(dailyAsked, () => dailyRoute);
  const prodApi = googleApi(prodAsked, () => prodRoute);
  await new Promise<void>((r) => dailyApi.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => prodApi.listen(0, "127.0.0.1", r));
  const dailyBase = `http://127.0.0.1:${(dailyApi.address() as AddressInfo).port}`;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "ag", name: "Agy", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } },
      { id: "ag-co", name: "Agy Co", runtime: "agy", home: "homes/ag-co", access: { kind: "subscription" } },
      { id: "ag-d", name: "Agy direct", runtime: "agy", home: "homes/ag-d", access: { kind: "subscription" }, directQuota: true },
      { id: "k1", name: "Kiro", runtime: "kiro", home: "homes/k1", access: { kind: "subscription" } },
      { id: "k-empty", name: "Kiro empty", runtime: "kiro", home: "homes/k-empty", access: { kind: "subscription" } },
      { id: "k-kv", name: "Kiro kv", runtime: "kiro", home: "homes/k-kv", access: { kind: "subscription" } },
      { id: "k-bad", name: "Kiro bad", runtime: "kiro", home: "homes/k-bad", access: { kind: "subscription" } },
      { id: "k-oidc", name: "Kiro oidc", runtime: "kiro", home: "homes/k-oidc", access: { kind: "subscription" } },
      { id: "k-broken", name: "Kiro broken", runtime: "kiro", home: "homes/k-broken", access: { kind: "subscription" } },
      { id: "k-slow", name: "Kiro slow", runtime: "kiro", home: "homes/k-slow", access: { kind: "subscription" } },
    ],
  });
  const homeOf = (id: string) => join(a.data, "homes", id);
  const agyTokenOf = (id: string) => join(homeOf(id), "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const signIn = (id: string, extra: object) => {
    mkdirSync(join(agyTokenOf(id), ".."), { recursive: true });
    writeFileSync(agyTokenOf(id), JSON.stringify({ token: { access_token: "ya29.ok", token_type: "Bearer", refresh_token: "1//refresh" }, ...extra }));
  };
  signIn("ag", { auth_method: "oauth", id_token_email: "me@gmail.com" });
  signIn("ag-co", { auth_method: "gcp", id_token_email: "me@company.test", project_id: "company-project" });
  signIn("ag-d", { auth_method: "oauth", id_token_email: "me@gmail.com" });
  const kiroDb = (id: string) => join(homeOf(id), "kiro", "data", "kiro-cli", "data.sqlite3");
  const makeKiroDb = (id: string, token: string, expiresAt: string, withKv = true) => {
    mkdirSync(join(kiroDb(id), ".."), { recursive: true });
    // (waits its turn behind a renewal the station still runs of it, as the stand-in's renewals do)
    const db = new DatabaseSync(kiroDb(id), { timeout: 30_000 });
    db.exec("CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB); DELETE FROM auth_kv;");
    const arn = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK";
    if (withKv) db.prepare("INSERT OR REPLACE INTO auth_kv (key, value) VALUES (?, ?)").run("kirocli:social:token", JSON.stringify({ access_token: token, expires_at: expiresAt, profile_arn: arn }));
    db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run("api.codewhisperer.profile", Buffer.from(JSON.stringify({ arn }), "utf8"));
    db.close();
  };
  const farFuture = "2099-01-01T00:00:00Z";
  makeKiroDb("k1", "tok-valid", farFuture);
  makeKiroDb("k-kv", "", farFuture, false);
  makeKiroDb("k-slow", "tok-slow", farFuture);
  {
    // An OIDC login: its profile from the state table, its region from its device registration.
    mkdirSync(join(kiroDb("k-oidc"), ".."), { recursive: true });
    const db = new DatabaseSync(kiroDb("k-oidc"));
    db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);");
    db.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:odic:token", JSON.stringify({ access_token: "oidc-tok" }));
    db.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:odic:device-registration", JSON.stringify({ region: "eu-central-1" }));
    db.prepare("INSERT INTO state VALUES (?, ?)").run("api.codewhisperer.profile", Buffer.from(JSON.stringify({ arn: "arn:aws:codewhisperer:eu-central-1:111122223333:profile/TEST" }), "utf8"));
    db.close();
    mkdirSync(join(kiroDb("k-broken"), ".."), { recursive: true });
    const broken = new DatabaseSync(kiroDb("k-broken"));
    broken.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB);");
    broken.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:social:token", "{broken");
    broken.close();
  }
  mkdirSync(join(kiroDb("k-bad"), ".."), { recursive: true });
  writeFileSync(kiroDb("k-bad"), "this is not a database");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = {
    PATH: `${clis}:${binOf("a-reply")}`,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    GEMINI_API_KEY: "machine-key",
    STILLFAIL_KIRO_API: `http://127.0.0.1:${(kiroApi.address() as AddressInfo).port}`,
    STILLFAIL_AGY_QUOTA_URL: dailyBase,
    STILLFAIL_AGY_QUOTA_PRODUCTION_URL: `http://127.0.0.1:${(prodApi.address() as AddressInfo).port}`,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const quota = async (id: string): Promise<any> => {
      const bytes = Buffer.from("{}");
      const r = await adminRaw(owner.conn, "POST", `/profiles/${id}/quota`, { "content-type": "application/json", "stillfail-lang": "zh", "content-length": String(bytes.length) }, bytes);
      const text = r.body.toString("utf8");
      assert.equal(r.status, 200, text);
      const json = JSON.parse(text);
      return json.quota ?? json;
    };
    const agyKnobs = (s: string) => writeFileSync(join(ctl, "agy.env"), s);

    // Antigravity: `agy -p /usage` in the profile's files (its agy/ the HOME, its .gemini the gemini dir, tokens kept to
    // the file), the station's Gemini key scrubbed, no update of its own; each pool's windows by kind and group.
    agyKnobs("");
    const q = await quota("ag");
    assert.equal(q.state, "ok", JSON.stringify(q));
    assert.deepEqual(q.windows, [
      { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 25, resetsAt: Date.parse("2026-11-19T09:14:38Z"), minutes: 10080, scope: "gemini" },
      { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 10, resetsAt: Date.parse("2026-11-12T14:14:38Z"), minutes: 300, scope: "gemini" },
      { label: "每周 · Claude / GPT", kind: "weekly", group: "Claude / GPT", usedPercent: 60, resetsAt: Date.parse("2026-11-19T09:14:38Z"), minutes: 10080, scope: "3p" },
      { label: "5 小时 · Claude / GPT", kind: "rolling", group: "Claude / GPT", usedPercent: 100, resetsAt: Date.parse("2026-11-12T14:14:38Z"), minutes: 300, scope: "3p" },
    ]);
    const ran = JSON.parse(readFileSync(join(ctl, "agy.dump"), "utf8").trim().split("\n").at(-1)!);
    assert.deepEqual(ran.args, ["--log-file", "/dev/null", "-p", "/usage", "--output-format", "json"]);
    assert.deepEqual([ran.home, ran.geminiDir], [join(homeOf("ag"), "agy"), join(homeOf("ag"), "agy", ".gemini")]);
    assert.deepEqual([ran.fileTokens, ran.forceFileTokens], ["127.0.0.1 0 0", "1"]);
    assert.equal(ran.key, null, "scrubs inherited GEMINI_API_KEY");
    assert.equal(ran.updates, "true");
    assert.equal(ran.cloudCodeUrl, dailyBase, "Google's endpoint the CLI's too");
    // Without the Gemini week (no Google API asked by default): the windows it said.
    agyKnobs("export FAKE_AGY_USAGE_NO_GEMINI_WEEKLY=1\n");
    assert.deepEqual((await quota("ag")).windows, q.windows.slice(1));
    // A network failure (a whole-word EOF too) is no answer: what was read before stands.
    for (const err of ["dial tcp 127.0.0.1:1: connect: connection refused", "Post https://cloudcode-pa.googleapis.com: unexpected EOF", "TypeError: fetch failed", "read ECONNRESET", "socket hang up", "request timed out"]) {
      agyKnobs(`export FAKE_AGY_USAGE_ERROR='${err}'\n`);
      const kept = await quota("ag");
      assert.deepEqual([kept.state, kept.windows], ["ok", q.windows.slice(1)], `no answer for ${err}`);
    }
    // An account held: blocked; held until verified, with the page to verify it on.
    agyKnobs("export FAKE_AGY_USAGE_ERROR='Your account has been suspended (typeof check)'\n");
    assert.equal((await quota("ag")).state, "blocked");
    const page = "https://accounts.google.com/v3/signin/continue?plt=AKgnsbvgpMGWUxHL-LdY6TaKwyqigcx13EZGzlKmZcGrDxrNDt57SPhlkbXKa1uIKydtd8wIqmUCw2x25ooo2v5G_JN2S8spn6C0rCAJWTFB47we5La_Ckx-UMLZpie3MBHPZkmLQIIq&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
    writeFileSync(join(ctl, "verify.txt"), `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n\nAlternatively, try signing in with another personal Google account.\n\nPlease verify your account in your browser to continue:\n${page}`);
    agyKnobs(`export FAKE_AGY_USAGE_ERROR="$(cat ${ctl}/verify.txt)"\n`);
    const verify = await quota("ag");
    assert.deepEqual([verify.state, verify.detail], ["blocked", `Google 要求先验证这个账号才能用 Antigravity。用登录了这个 Google 账号的浏览器打开下面的链接完成验证，然后重新查询额度\n${page}`]);
    // No windows: a person's account says it could not read them; a company's paying as it goes has none to show.
    agyKnobs("export FAKE_AGY_USAGE_EMPTY=1\n");
    const empty = await quota("ag");
    assert.deepEqual([empty.state, empty.detail], ["unavailable", "Antigravity CLI 没有返回额度信息"]);
    const payGo = await quota("ag-co");
    assert.deepEqual([payGo.state, payGo.windows, payGo.detail], ["unsupported", [], "这个企业账号按用量计费，没有固定额度"]);
    // ── `directQuota`: Google's Cloud Code API asked beside the CLI, as the CLI asks it.
    const zh = JSON.parse(readFileSync(fileURLToPath(new URL("../../../../client/i18n/catalog/zh/station.json", import.meta.url)), "utf8"));
    const cliUA = /^antigravity\/cli\/\d+\.\d+\.\d+/;
    const asked = (list: GAsked[]) => list.map((r) => [r.url, r.body, r.ua]);
    const reset = (...lists: GAsked[][]) => { for (const l of lists) l.length = 0; };
    const weeklyReset = "2030-01-20T08:00:00Z";
    const prodReset = "2030-01-21T08:00:00Z";
    const geminiReset = "2030-01-15T08:00:00Z";
    const thirdPartyReset = "2030-01-15T08:15:00Z";
    agyKnobs("");
    let tier: object | null = { paidTier: { id: "g1-pro-tier" } };
    let summaryStatus = 200;
    let dailyWeekly = true;
    let dailyFiveHour = false;
    let geminiSpent = false;
    let googleDown = false;
    dailyRoute = (r) => {
      if (googleDown) return "drop";
      if (r.url.endsWith(":loadCodeAssist")) return { status: 200, body: tier === null ? { ineligibleTiers: [{ tierId: "free-tier", reasonCode: "UNSUPPORTED_LOCATION" }] } : { ...tier, cloudaicompanionProject: "aicode-consumers" } };
      if (r.url.endsWith(":retrieveUserQuotaSummary")) {
        if (summaryStatus !== 200) return { status: summaryStatus, body: { error: { message: "internal" } } };
        // (Google leaves Gemini's group out where the User-Agent is not the CLI's)
        const gemini = [
          ...(dailyWeekly ? [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.68, resetTime: weeklyReset }] : []),
          ...(dailyFiveHour ? [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.96, resetTime: geminiReset }] : []),
        ];
        return { status: 200, body: { groups: [
          ...(cliUA.test(r.ua ?? "") && gemini.length > 0 ? [{ displayName: "Gemini Models", buckets: gemini }] : []),
          { displayName: "Claude and GPT models", buckets: [{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 }, { bucketId: "3p-5h", window: "5h", remainingFraction: 0.9, resetTime: thirdPartyReset }] },
        ] } };
      }
      if (r.url.endsWith(":fetchAvailableModels")) return { status: 200, body: { models: {
        "gemini-4-hydrogen-sonar": { quotaInfo: { ...(geminiSpent ? {} : { remainingFraction: 0.92 }), resetTime: geminiReset } },
        "gemini-3.8-flash-tiered": { quotaInfo: { ...(geminiSpent ? {} : { remainingFraction: 0.98 }), resetTime: geminiReset } },
        "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 0.9, resetTime: thirdPartyReset } },
        tab_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
        // (no fraction and no reset, or a fraction in words: neither is a pool's reading)
        "gemini-3-flash": { quotaInfo: {} },
        "gemini-2.5-flash": { quotaInfo: { remainingFraction: "unknown", resetTime: geminiReset } },
      } } };
      return { status: 404, body: {} };
    };
    prodRoute = (r) => r.url.endsWith(":retrieveUserQuotaSummary")
      ? { status: 200, body: { groups: cliUA.test(r.ua ?? "") ? [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1, resetTime: prodReset }] }] : [] } }
      : { status: 404, body: {} };
    // The CLI saying Gemini's week: nothing asked.
    assert.deepEqual((await quota("ag-d")).windows, q.windows);
    assert.deepEqual([dailyAsked, prodAsked], [[], []]);
    // Without it: the week from daily, asked with the sign-in's token as the CLI asks; production not asked.
    agyKnobs("export FAKE_AGY_USAGE_NO_GEMINI_WEEKLY=1\n");
    const supplemented = await quota("ag-d");
    const dailyWeek = { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 32, resetsAt: Date.parse(weeklyReset), minutes: 10080, scope: "gemini" };
    assert.deepEqual(supplemented.windows, [dailyWeek, ...q.windows.slice(1)]);
    assert.deepEqual(asked(dailyAsked), [
      ["/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }, "antigravity/cli/1.5.15"],
      ["/v1internal:retrieveUserQuotaSummary", { project: "aicode-consumers" }, "antigravity/cli/1.5.15"],
    ]);
    assert.deepEqual(prodAsked, []);
    // Not turned on: only the CLI is asked, Gemini's week stays missing.
    reset(dailyAsked);
    assert.deepEqual((await quota("ag")).windows, q.windows.slice(1));
    assert.deepEqual([dailyAsked, prodAsked], [[], []]);
    // Daily's summary failing: no week, production not asked (its untouched pool would read 0%).
    summaryStatus = 500;
    assert.deepEqual((await quota("ag-d")).windows, q.windows.slice(1));
    assert.deepEqual(prodAsked, []);
    // Daily answering without the week: production's.
    summaryStatus = 200;
    dailyWeekly = false;
    const prodWeek = { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 0, resetsAt: Date.parse(prodReset), minutes: 10080, scope: "gemini" };
    assert.deepEqual((await quota("ag-d")).windows, [prodWeek, ...q.windows.slice(1)]);
    assert.deepEqual(asked(prodAsked), [["/v1internal:retrieveUserQuotaSummary", { project: "aicode-consumers" }, "antigravity/cli/1.5.15"]]);

    // An account the CLI refuses for its location: not turned on, reported concisely, nothing asked.
    const locationErr = "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";
    agyKnobs(`export FAKE_AGY_USAGE_ERROR='${locationErr}'\n`);
    reset(dailyAsked, prodAsked);
    const refused = await quota("ag");
    assert.deepEqual([refused.state, refused.detail], ["unavailable", zh["station.quota.agyLocationUnavailable"]]);
    assert.deepEqual(dailyAsked, []);
    // Turned on, a paid tier: its plan and its pools from Google's summary and models (no week anywhere: production's
    // asked, then left out).
    tier = { currentTier: { id: "free-tier", name: "Free" }, paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" } };
    prodRoute = () => ({ status: 200, body: { groups: [] } });
    const gemini5h = { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 8, resetsAt: Date.parse(geminiReset), minutes: 300, scope: "gemini" };
    const thirdParty = [
      { label: "每周 · Claude / GPT", kind: "weekly", group: "Claude / GPT", usedPercent: 0, resetsAt: null, minutes: 10080, scope: "3p" },
      { label: "5 小时 · Claude / GPT", kind: "rolling", group: "Claude / GPT", usedPercent: 10, resetsAt: Date.parse(thirdPartyReset), minutes: 300, scope: "3p" },
    ];
    const fallback = await quota("ag-d");
    assert.deepEqual([fallback.state, fallback.plan, fallback.windows], ["ok", "Ultra 5x", [gemini5h, ...thirdParty]]);
    assert.ok(dailyAsked.length > 0 && dailyAsked.every((r) => r.ua === "antigravity/cli/1.5.15"));
    // A pool spent (its fraction left out, its reset said): 100%.
    geminiSpent = true;
    assert.deepEqual((await quota("ag-d")).windows, [{ ...gemini5h, usedPercent: 100 }, ...thirdParty]);
    // Daily's week after the models' 5 hours; both of Gemini's from the summary: none taken twice.
    dailyWeekly = true;
    assert.deepEqual((await quota("ag-d")).windows, [{ ...gemini5h, usedPercent: 100 }, dailyWeek, ...thirdParty]);
    dailyFiveHour = true;
    assert.deepEqual((await quota("ag-d")).windows, [dailyWeek, { ...gemini5h, usedPercent: 4 }, ...thirdParty]);
    dailyFiveHour = false;
    // Daily's summary failing: the models' pools alone, production not asked.
    summaryStatus = 500;
    reset(prodAsked);
    geminiSpent = false;
    assert.deepEqual((await quota("ag-d")).windows, [gemini5h, { ...thirdParty[1], usedPercent: 10 }]);
    assert.deepEqual(prodAsked, []);
    summaryStatus = 200;
    // Neither a paid nor a current tier: no plan, held, never the location's words.
    tier = null;
    const noPlan = await quota("ag-d");
    assert.deepEqual([noPlan.state, noPlan.detail], ["blocked", zh["station.quota.agyNoPlan"]]);
    // Another eligibility refusal: Google's words as they are, never "no plan", turned on or not.
    agyKnobs("export FAKE_AGY_USAGE_ERROR='Eligibility check failed: Your current account is not eligible for Antigravity. Your administrator has turned it off.'\n");
    assert.ok((await quota("ag-d")).detail.includes("Your administrator has turned it off"));
    assert.ok((await quota("ag")).detail.includes("Your administrator has turned it off"));
    // Google's API not answering: fall back to the concise location refusal.
    agyKnobs(`export FAKE_AGY_USAGE_ERROR='${locationErr}'\n`);
    googleDown = true;
    assert.equal((await quota("ag-d")).detail, zh["station.quota.agyLocationUnavailable"]);
    googleDown = false;
    // A sign-in run out (the CLI asking for an interactive sign-in) is one to sign in again, read without waiting it out.
    agyKnobs("export FAKE_AGY_SIGNED_OUT=1\n");
    const started = Date.now();
    const out = await quota("ag");
    assert.deepEqual([out.state, out.detail], ["unavailable", "登录已过期或失效"]);
    assert.ok(Date.now() - started < 30_000, "not waited out");

    // A renewal that never ends is given up at its deadline: no answer (asked first, it waits while the rest goes on).
    slowAnswer = (auth) => (auth === "Bearer tok-slow" ? { status: 401, body: { message: "Token expired" } } : null);
    const slow = quota("k-slow");
    slow.catch(() => {});
    // (its one ask made before the rest is asked, so theirs are told apart by order)
    await given("the slow login asked", () => kiroAsked.some((r) => r.auth === "Bearer tok-slow"), station.err);
    // Kiro: its isolated SQLite login asked at Kiro's API, its monthly allowance and plan as the live answer says.
    const ok = await quota("k1");
    assert.equal(ok.state, "ok", JSON.stringify(ok));
    assert.equal(ok.plan, "Kiro Student");
    assert.equal(ok.credits?.balance, "966.46 / 1000");
    assert.deepEqual(ok.windows, [{ label: "每月", kind: "monthly", usedPercent: 3, resetsAt: 1798761600000, minutes: 30 * 24 * 60 }]);
    assert.equal(kiroAsked.at(-1)!.method, "GET");
    assert.equal(kiroAsked.at(-1)!.auth, "Bearer tok-valid");
    assert.ok(kiroAsked.at(-1)!.url.startsWith("/getUsageLimits?origin=AI_EDITOR&resourceType=CREDIT&isEmailRequired=true&profileArn="), kiroAsked.at(-1)!.url);
    // A 401 renews it once by `kiro-cli whoami --format json`, read again from its file, asked again; its account noted.
    makeKiroDb("k1", "tok-stale", farFuture);
    writeFileSync(join(ctl, "kiro.mode"), "rotate");
    kiroAsked.length = 0;
    kiroAnswer = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : { status: 401, body: { message: "Token expired" } });
    assert.equal((await quota("k1")).state, "ok");
    assert.deepEqual(kiroAsked.map((r) => r.auth), ["Bearer tok-stale", "Bearer tok-refreshed"]);
    assert.ok(readFileSync(join(ctl, "kiro.runs"), "utf8").split("\n").includes("whoami --format json"));
    assert.equal(JSON.parse(readFileSync(join(homeOf("k1"), "kiro", "account.json"), "utf8")).email, "user@example.com");
    // Refused (suspended): blocked; throttled: no answer; no login at all: signed out.
    kiroAnswer = () => ({ status: 403, body: { message: "Your account has been suspended" } });
    assert.equal((await quota("k1")).state, "blocked");
    kiroAnswer = () => ({ status: 429, body: { message: "Too many requests" } });
    // (no answer: an allowance read before stands only where it was a reading, not a refusal)
    assert.equal((await quota("k1")).state, "unavailable");
    const none = await quota("k-empty");
    assert.deepEqual([none.state, none.detail], ["unavailable", "登录已过期或失效"]);
    // Bonuses alone (no base allowance, no trial): ok, with a bonus window.
    kiroAnswer = () => ({ status: 200, body: { subscriptionInfo: { subscriptionTitle: "KIRO FREE" }, usageBreakdownList: [{ resourceType: "CREDIT", usageLimit: 0, currentUsage: 0, bonuses: [{ bonusCode: "WELCOME", status: "ACTIVE", usageLimit: 100, currentUsage: 25, expiresAt: 1799999999 }] }] } });
    const bonus = await quota("k1");
    assert.equal(bonus.state, "ok", JSON.stringify(bonus));
    assert.deepEqual(bonus.windows, [{ label: "赠送", kind: "bonus", usedPercent: 25, resetsAt: 1799999999000 }]);
    assert.deepEqual(bonus.credits, { hasCredits: true, unlimited: false, balance: "75 / 100" });
    // A free tier's active trial (a bonus spent beside it, one expired left out).
    kiroAnswer = () => ({ status: 200, body: { overageConfiguration: { overageStatus: "ENABLED" }, subscriptionInfo: { subscriptionTitle: "KIRO FREE" }, usageBreakdownList: [{ resourceType: "CREDIT", usageLimit: 0, currentUsage: 0,
      freeTrialInfo: { freeTrialStatus: "ACTIVE", usageLimitWithPrecision: 500.0, currentUsageWithPrecision: 500.0, freeTrialExpiry: 1799999999.0 },
      bonuses: [{ status: "ACTIVE", usageLimit: 100, currentUsage: 100 }, { status: "EXPIRED", usageLimit: 999, currentUsage: 0 }] }] } });
    const trial = await quota("k1");
    assert.deepEqual([trial.state, trial.plan, trial.windows, trial.credits], ["ok", "Kiro Free", [{ label: "试用", kind: "trial", usedPercent: 100, resetsAt: 1799999999000 }], { hasCredits: true, unlimited: false, balance: "0 / 600" }]);
    // An OIDC login asked with its token for its profile; a token that does not read is no login.
    kiroAnswer = () => ({ status: 200, body: okBody });
    kiroAsked.length = 0;
    assert.equal((await quota("k-oidc")).state, "ok");
    assert.equal(kiroAsked.at(-1)!.auth, "Bearer oidc-tok");
    assert.ok(kiroAsked.at(-1)!.url.includes(`profileArn=${encodeURIComponent("arn:aws:codewhisperer:eu-central-1:111122223333:profile/TEST")}`), kiroAsked.at(-1)!.url);
    assert.equal((await quota("k-broken")).detail, "登录已过期或失效");
    // A token running out within the minute is renewed before it is asked.
    makeKiroDb("k1", "tok-soon", new Date(Date.now() + 30_000).toISOString());
    kiroAsked.length = 0;
    kiroAnswer = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : { status: 401, body: {} });
    assert.equal((await quota("k1")).state, "ok");
    assert.deepEqual(kiroAsked.map((r) => r.auth), ["Bearer tok-refreshed"]);
    // A token refused (403) is renewed and asked again; refused again it is signed out, never blocked.
    makeKiroDb("k1", "tok-stale-403", farFuture);
    kiroAsked.length = 0;
    const rejected = { status: 403, body: { __type: "com.amazon.aws.codewhisperer#AccessDeniedException", message: "The bearer token included in the request is invalid." } };
    kiroAnswer = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : rejected);
    assert.equal((await quota("k1")).state, "ok");
    assert.deepEqual(kiroAsked.map((r) => r.auth), ["Bearer tok-stale-403", "Bearer tok-refreshed"]);
    makeKiroDb("k1", "tok-stale-403", farFuture);
    kiroAnswer = () => rejected;
    const twice = await quota("k1");
    assert.deepEqual([twice.state, twice.detail], ["unavailable", "登录已过期或失效"]);
    // Renewed before it was asked and then refused: signed out.
    makeKiroDb("k1", "tok-soon", new Date(Date.now() + 30_000).toISOString());
    kiroAnswer = () => rejected;
    const pre = await quota("k1");
    assert.deepEqual([pre.state, pre.detail], ["unavailable", "登录已过期或失效"]);
    // A renewal that exits 0 without a new token: signed out.
    makeKiroDb("k1", "tok-stale", farFuture);
    writeFileSync(join(ctl, "kiro.mode"), "");
    kiroAnswer = () => ({ status: 401, body: {} });
    assert.deepEqual([(await quota("k1")).state, (await quota("k1")).detail], ["unavailable", "登录已过期或失效"]);
    // A login file that cannot be read is no answer (nothing read before: none to show), an empty one signed out.
    const corrupt = await quota("k-bad");
    assert.deepEqual([corrupt.state, corrupt.detail], ["unavailable", "无法连接服务商，请检查此 station 的网络或代理"]);
    const emptyKv = await quota("k-kv");
    assert.deepEqual([emptyKv.state, emptyKv.detail], ["unavailable", "登录已过期或失效"]);
    const gaveUp = await slow;
    assert.deepEqual([gaveUp.state, gaveUp.detail], ["unavailable", "无法连接服务商，请检查此 station 的网络或代理"]);
  } finally {
    await ep.close();
    await station.stop();
    for (const srv of [kiroApi, dailyApi, prodApi]) {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }
});
test("blackbox HTTP: POST /profiles/:id/quota reads an Antigravity sign-in by `agy -p /usage` in its files and a Kiro login at Kiro's API, renewed by `kiro-cli`", { skip, timeout: 90000 }, () => agyKiro);

// The rest of accounts-quota.test.ts's allowances as the station answers them: MiniMax, GLM, a Claude subscription's
// usage and its login renewed under Claude Code's locks, Codex at ChatGPT's usage endpoint, Copilot, Kimi, Grok and an
// Antigravity answer's buckets. One zh station, one stand-in provider (each under its own path), stand-in CLIs.

type QAsked = { method: string; url: string; headers: Record<string, string>; body: any };
type QReply = { status: number; body: unknown; delayMs?: number; drop?: boolean };

const providers = laneB(async () => {
  const asked: QAsked[] = [];
  const route: Record<string, (a: QAsked) => QReply> = {};
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: any = text;
      try { body = text === "" ? undefined : JSON.parse(text); } catch {}
      const a: QAsked = { method: req.method ?? "", url: req.url ?? "", headers: req.headers as Record<string, string>, body };
      asked.push(a);
      const key = Object.keys(route).find((k) => a.url.startsWith(k));
      const r = key ? route[key]!(a) : { status: 404, body: {} };
      if (r.drop) return void req.socket.destroy();
      const send = () => res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
      if (r.delayMs) setTimeout(send, r.delayMs);
      else send();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const since = (n: number) => asked.slice(n);

  const ctl = fresh("ctl");
  const clis = fresh("clis");
  // (its version said, its output closed a while before it exits, as coreutils' close_stdout does on the way out:
  // the code it ends with still counts)
  writeFileSync(join(clis, "claude"), `#!/bin/sh\nif [ "$1" = --version ] && [ -f ./version ]; then /bin/cat ./version; exec 1>&-; /bin/sleep 0.3; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  writeFileSync(join(clis, "grok"), `#!/bin/sh\n/bin/cat > /dev/null\necho '{"jsonrpc":"2.0","id":1,"result":{}}'\nprintf '{"jsonrpc":"2.0","id":2,"result":%s}\\n' "$(/bin/cat ${ctl}/grok.json)"\n`, { mode: 0o755 });
  writeFileSync(join(clis, "agy"), `#!/bin/sh\n[ "$4" = /usage ] || exit 9\n/bin/cat ${ctl}/agy.out\n`, { mode: 0o755 });

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const sub = (id: string, runtime: string) => ({ id, name: id, runtime, home: `homes/${id}`, access: { kind: "subscription" } });
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "mm-ord", name: "mm", home: "homes/mm-ord", access: { kind: "api-provider", provider: "minimax-cn", key: "ordinary-key" } },
      { id: "mm-cp", name: "mm", home: "homes/mm-cp", access: { kind: "api-provider", provider: "minimax-cn", key: "sk-cp-test" } },
      { id: "glm", name: "glm", runtime: "pi", home: "homes/glm", access: { kind: "api-provider", provider: "zai-coding-cn", key: "glm-test" } },
      { id: "km", name: "km", home: "homes/km", access: { kind: "api-provider", provider: "kimi-code", key: "km-key" } },
      sub("cl", "claude"), sub("cl-r", "claude"), sub("cl-n", "claude"), sub("cl-lk", "claude"), sub("cl-ab", "claude"), sub("cl-ua", "claude"),
      sub("cx", "codex"), sub("cx-none", "codex"), sub("cx-down", "codex"),
      sub("cp", "copilot"), sub("gk", "grok"), sub("ag", "agy"),
    ],
  });
  const homeOf = (id: string) => { const h = join(a.data, "homes", id); mkdirSync(h, { recursive: true }); return h; };
  const credentials = (expires: number, token = "old") => ({
    otherCredential: { keep: true },
    claudeAiOauth: { accessToken: token, refreshToken: "refresh-old", expiresAt: expires, scopes: ["user:profile", "user:inference"], subscriptionType: "max", clientId: "test-client" },
  });
  const login = (id: string, data: object) => writeFileSync(join(homeOf(id), ".credentials.json"), JSON.stringify(data));
  const lasting = () => Date.now() + 3_600_000;
  writeFileSync(join(homeOf("cx"), "auth.json"), JSON.stringify({ tokens: { access_token: "at", account_id: "acc" } }));
  writeFileSync(join(homeOf("cx-down"), "auth.json"), JSON.stringify({ tokens: { access_token: "at" } }));
  homeOf("cx-none");
  mkdirSync(join(homeOf("cp"), "copilot"), { recursive: true });
  writeFileSync(join(homeOf("cp"), "copilot", "github-token"), "gho_fakefakefakefakefakefake");
  mkdirSync(join(homeOf("gk"), "grok"), { recursive: true });
  writeFileSync(join(homeOf("gk"), "grok", "auth.json"), "{}");
  mkdirSync(join(homeOf("ag"), "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(homeOf("ag"), "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { access_token: "ya29.ok" }, auth_method: "oauth" }));

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = {
    PATH: `${clis}:${binOf("a-reply")}`,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_ANTHROPIC_API: `${base}/anth`,
    STILLFAIL_CLAUDE_TOKEN_URL: `${base}/token`,
    STILLFAIL_MINIMAX_QUOTA_URL: `${base}/v1/token_plan/remains`,
    STILLFAIL_GLM_QUOTA_URL: `${base}/api/monitor/usage/quota/limit`,
    STILLFAIL_CHATGPT_API: `${base}/chatgpt`,
    STILLFAIL_COPILOT_USER_URL: `${base}/copilot/user`,
    STILLFAIL_KIMI_API: `${base}/kimi`,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const quota = async (id: string): Promise<any> => {
      const bytes = Buffer.from("{}");
      const r = await adminRaw(owner.conn, "POST", `/profiles/${id}/quota`, { "content-type": "application/json", "stillfail-lang": "zh", "content-length": String(bytes.length) }, bytes);
      const text = r.body.toString("utf8");
      assert.equal(r.status, 200, text);
      const json = JSON.parse(text);
      return json.quota ?? json;
    };

    // ── MiniMax Token Plan: its shared text allowance; an ordinary key is none and asks nothing.
    const start = 1_800_000_000_000;
    const end = start + 5 * 60 * 60_000;
    const weeklyEnd = start + 7 * 24 * 60 * 60_000;
    route["/v1/token_plan/remains"] = () => ({ status: 200, body: { base_resp: { status_code: 0 }, model_remains: [
      { model_name: "video", current_interval_remaining_percent: 10, start_time: start, end_time: end },
      { model_name: "general", start_time: start, end_time: end, current_interval_remaining_percent: 75, weekly_start_time: start, weekly_end_time: weeklyEnd, current_weekly_remaining_percent: 95 },
    ] } });
    let n = asked.length;
    assert.equal((await quota("mm-ord")).state, "unsupported");
    assert.equal(since(n).length, 0);
    const mm = await quota("mm-cp");
    assert.equal(mm.state, "ok");
    assert.deepEqual(mm.windows, [
      { label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 25, resetsAt: end },
      { label: "每周", kind: "weekly", minutes: 10080, usedPercent: 5, resetsAt: weeklyEnd },
    ]);
    assert.deepEqual(since(n).map((r) => [r.method, r.url, r.headers.authorization]), [["GET", "/v1/token_plan/remains", "Bearer sk-cp-test"]]);

    // ── GLM Coding Plan: its token windows; a failed lookup unavailable.
    let glmCode = 200;
    route["/api/monitor/usage/quota/limit"] = () => ({ status: 200, body: { code: glmCode, data: { limits: [
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 11, nextResetTime: start },
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 },
      { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 37, nextResetTime: start },
    ] } } });
    n = asked.length;
    const glm = await quota("glm");
    assert.equal(glm.state, "ok");
    assert.deepEqual(glm.windows, [
      { label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 0, resetsAt: null },
      { label: "每周", kind: "weekly", minutes: 10080, usedPercent: 11, resetsAt: start },
    ]);
    assert.deepEqual(since(n).map((r) => [r.method, r.url, r.headers.authorization]), [["GET", "/api/monitor/usage/quota/limit", "Bearer glm-test"]]);
    glmCode = 401;
    assert.equal((await quota("glm")).state, "unavailable");

    // ── A Claude subscription's usage (its token renewed where refused, as its login says).
    let usage: (a: QAsked) => QReply = () => ({ status: 200, body: {} });
    let token: (a: QAsked) => QReply = () => ({ status: 200, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800 } });
    route["/anth/api/oauth/usage"] = (q) => usage(q);
    route["/token"] = (q) => token(q);
    const fresh_ = () => login("cl", credentials(lasting(), "t"));
    // An account its provider refuses is blocked; a sign-in no longer good is not.
    fresh_();
    usage = () => ({ status: 403, body: { error: { message: "This organization has been disabled." } } });
    const blocked = await quota("cl");
    assert.equal(blocked.state, "blocked");
    assert.ok(String(blocked.detail).includes("This organization has been disabled"), blocked.detail);
    fresh_();
    usage = () => ({ status: 401, body: { error: { message: "OAuth token has expired" } } });
    const expired = await quota("cl");
    assert.deepEqual([expired.state, expired.detail], ["unavailable", "登录已过期或失效"]);
    fresh_();
    usage = () => ({ status: 401, body: { detail: "Your account has been deactivated" } });
    assert.equal((await quota("cl")).state, "blocked");
    // Whether its usage credits (what Fast is billed to) are on.
    let extra: unknown = { is_enabled: true, monthly_limit: 5000 };
    usage = () => ({ status: 200, body: { five_hour: { utilization: 5, resets_at: null }, extra_usage: extra } });
    fresh_();
    assert.equal((await quota("cl")).extraUsage, true);
    extra = { is_enabled: false };
    assert.equal((await quota("cl")).extraUsage, false);
    extra = null;
    assert.equal("extraUsage" in (await quota("cl")), false, "not said: not known");
    // A model's own week read apart from the account's windows.
    const week = { utilization: 10, resets_at: "2026-11-16T11:59:59.936566+00:00" };
    const limits = [
      { kind: "weekly_all", group: "weekly", percent: 10, resets_at: week.resets_at, scope: null, is_active: true },
      { kind: "weekly_scoped", group: "weekly", percent: 8, resets_at: "2026-11-16T11:59:59.936748+00:00", scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: false },
      { kind: "weekly_scoped", group: "weekly", percent: 40, resets_at: null, scope: { model: { id: null, display_name: "Opus" }, surface: null } },
      { kind: "session_scoped", group: "session", percent: 1, resets_at: null, scope: { model: { id: null, display_name: "Fable" }, surface: null } },
    ];
    usage = () => ({ status: 200, body: { five_hour: null, seven_day: week, seven_day_opus: { utilization: 40, resets_at: null }, limits } });
    const scopedQ = await quota("cl");
    const resetsAt = Date.parse("2026-11-16T11:59:59.936Z");
    assert.deepEqual(scopedQ.windows, [
      { label: "每周", kind: "weekly", usedPercent: 10, resetsAt, minutes: 10080 },
      { label: "每周 · Opus", kind: "weekly", group: "Opus", usedPercent: 40, resetsAt: null, minutes: 10080 },
    ]);
    assert.deepEqual(scopedQ.scoped, [{ label: "每周 · Fable", kind: "weekly", group: "Fable", usedPercent: 8, resetsAt, minutes: 10080, scope: "Fable" }]);
    usage = () => ({ status: 200, body: { seven_day: week, limits: [limits[0]] } });
    assert.equal("scoped" in (await quota("cl")), false);
    // A provider in trouble itself gives no answer about the allowance (the reading before stands); what it says of
    // the account is one.
    for (const status of [500, 503, 429, 401, 403, 404]) {
      fresh_();
      usage = () => ({ status: 200, body: { five_hour: { utilization: 7, resets_at: null } } });
      assert.equal((await quota("cl")).state, "ok");
      fresh_();
      usage = () => ({ status, body: {} });
      const q = await quota("cl");
      if (status >= 429 && status !== 401 && status !== 403 && status !== 404) assert.deepEqual([q.state, q.windows[0]?.usedPercent], ["ok", 7], `no answer at ${status}`);
      else assert.notEqual(q.state, "ok", `an answer at ${status}`);
    }

    // ── Renewing a Claude login.
    // Parallel reads renew once with no claude process, and keep what else the login holds.
    token = () => ({ status: 200, delayMs: 50, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800, refresh_token_expires_in: 86400, scope: "user:profile user:inference" } });
    usage = (q) => (q.headers.authorization === "Bearer new" ? { status: 200, body: { five_hour: { utilization: 42 } } } : { status: 401, body: { error: { message: "expired" } } });
    login("cl-r", credentials(1));
    n = asked.length;
    const [q1, q2] = await Promise.all([quota("cl-r"), quota("cl-r")]);
    for (const q of [q1, q2]) assert.equal(q.windows[0].usedPercent, 42);
    const posts = since(n).filter((r) => r.method === "POST");
    assert.equal(posts.length, 1);
    assert.deepEqual([posts[0]!.body.refresh_token, posts[0]!.body.client_id, posts[0]!.body.scope], ["refresh-old", "test-client", "user:profile user:inference"]);
    const credFile = join(homeOf("cl-r"), ".credentials.json");
    const stored = JSON.parse(readFileSync(credFile, "utf8"));
    assert.deepEqual([stored.claudeAiOauth.refreshToken, stored.claudeAiOauth.subscriptionType, stored.otherCredential.keep], ["refresh-new", "max", true]);
    assert.equal(statSync(credFile).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(homeOf("cl-r"), ".oauth_refresh.lock")));
    // An early 401 renews and asks once more.
    login("cl-r", credentials(lasting()));
    n = asked.length;
    assert.equal((await quota("cl-r")).state, "ok");
    assert.deepEqual(since(n).map((r) => r.method), ["GET", "POST", "GET"]);
    // A failed renewal keeps the login as it was (its words naming no refresh token); the next try renews.
    const original = JSON.stringify(credentials(1));
    writeFileSync(credFile, original);
    token = () => ({ status: 503, body: {} });
    const failed = await quota("cl-r");
    assert.equal(failed.state, "unavailable");
    assert.ok(String(failed.detail).includes("503") && !String(failed.detail).includes("refresh-old"), failed.detail);
    assert.equal(readFileSync(credFile, "utf8"), original);
    token = () => ({ status: 200, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800 } });
    assert.equal((await quota("cl-r")).state, "ok");
    // A login that can no longer be renewed is over (run out with nothing to renew it with, or its refresh refused);
    // one not renewed for now says nothing of the login.
    login("cl-n", { claudeAiOauth: { accessToken: "old", expiresAt: 1 } });
    const none = await quota("cl-n");
    assert.deepEqual([none.state, none.detail], ["unavailable", "Claude 登录已过期且无法续期，请重新登录"]);
    login("cl-n", credentials(1));
    token = () => ({ status: 400, body: { error: "invalid_grant" } });
    const refusedQ = await quota("cl-n");
    assert.deepEqual([refusedQ.state, refusedQ.detail], ["unavailable", "Claude 登录续期被拒绝（400），请重新登录"]);
    login("cl-n", credentials(1));
    token = () => ({ status: 503, body: {} });
    const later = await quota("cl-n");
    assert.deepEqual([later.state, later.detail], ["unavailable", "Claude 登录暂时无法续期（503），请稍后重试"]);
    // Still refused after renewing: signed out.
    login("cl-n", credentials(lasting()));
    token = () => ({ status: 200, body: { access_token: "still-bad", refresh_token: "refresh-new", expires_in: 3600 } });
    usage = () => ({ status: 401, body: { error: "unauthorized" } });
    n = asked.length;
    const still = await quota("cl-n");
    assert.deepEqual([still.state, still.detail], ["unavailable", "登录已过期或失效"]);
    assert.deepEqual(since(n).map((r) => r.method), ["GET", "POST", "GET"]);
    // The CLI's legacy lock is waited for, and the token it saved read again.
    const lkHome = homeOf("cl-lk");
    login("cl-lk", credentials(1));
    const legacy = `${realpathSync(lkHome)}.lock`;
    mkdirSync(legacy);
    token = () => ({ status: 500, body: {} });
    usage = (q) => (q.headers.authorization === "Bearer cli-won" ? { status: 200, body: { five_hour: { utilization: 3 } } } : { status: 401, body: {} });
    const waiting = quota("cl-lk");
    await given("its own lock taken", () => existsSync(join(lkHome, ".oauth_refresh.lock")), station.err);
    const won = credentials(lasting(), "cli-won");
    login("cl-lk", won);
    rmdirSync(legacy);
    const wonQ = await waiting;
    assert.deepEqual([wonQ.state, wonQ.windows[0]?.usedPercent], ["ok", 3]);
    // An abandoned lock is taken over.
    const abHome = homeOf("cl-ab");
    login("cl-ab", credentials(1));
    const stale = join(abHome, ".oauth_refresh.lock");
    mkdirSync(stale);
    const old = (Date.now() - 61_000) / 1000;
    utimesSync(stale, old, old);
    token = () => ({ status: 200, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800 } });
    usage = (q) => (q.headers.authorization === "Bearer new" ? { status: 200, body: { five_hour: { utilization: 42 } } } : { status: 401, body: {} });
    assert.equal((await quota("cl-ab")).state, "ok");
    assert.ok(!existsSync(stale), "the lock let go once renewed");
    // The installed Claude Code's version is the User-Agent of the renewal and the reads; none made up without it.
    const ua = "claude-cli/2.1.100 (external, cli)";
    writeFileSync(join(homeOf("cl-ua"), "version"), "2.1.100 (Claude Code)\n");
    login("cl-ua", credentials(lasting()));
    n = asked.length;
    assert.equal((await quota("cl-ua")).state, "ok");
    assert.deepEqual(since(n).map((r) => [r.method, r.headers["user-agent"]]), [["GET", ua], ["POST", ua], ["GET", ua]]);
    rmSync(join(homeOf("cl-ua"), "version"));
    login("cl-ua", credentials(1));
    n = asked.length;
    assert.equal((await quota("cl-ua")).state, "ok");
    for (const r of since(n)) assert.ok(!String(r.headers["user-agent"] ?? "").startsWith("claude-cli/"));

    // ── Codex at ChatGPT's usage endpoint, with its auth.json's tokens.
    let wham: (q: QAsked) => QReply = () => ({ status: 200, body: {} });
    let resets: (q: QAsked) => QReply = () => ({ status: 503, body: {} });
    route["/chatgpt/backend-api/wham/usage"] = (q) => wham(q);
    route["/chatgpt/backend-api/wham/rate-limit-reset-credits"] = (q) => resets(q);
    wham = () => ({ status: 200, body: { plan_type: "pro", rate_limit: {
      primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_at: 1_900_000_000 },
      secondary_window: { used_percent: 80, limit_window_seconds: 604_800, reset_at: 1_900_500_000 },
    } } });
    n = asked.length;
    const cx = await quota("cx");
    assert.equal(cx.plan, "pro");
    assert.deepEqual(cx.windows, [
      { label: "5 小时", kind: "rolling", usedPercent: 30, resetsAt: 1_900_000_000_000, minutes: 300 },
      { label: "每周", kind: "weekly", usedPercent: 80, resetsAt: 1_900_500_000_000, minutes: 10080 },
    ]);
    assert.deepEqual([since(n)[0]!.url, since(n)[0]!.headers.authorization, since(n)[0]!.headers["chatgpt-account-id"]], ["/chatgpt/backend-api/wham/usage", "Bearer at", "acc"]);
    // No auth.json (the keychain keeps it): nothing to read it with.
    n = asked.length;
    assert.equal((await quota("cx-none")).state, "unavailable");
    assert.equal(since(n).length, 0);
    // Not reached: said so, in words.
    wham = () => ({ status: 200, body: {}, drop: true });
    const down = await quota("cx-down");
    assert.deepEqual([down.state, down.detail], ["unavailable", "无法连接服务商，请检查此 station 的网络或代理"]);
    // Credits and reset cards apart from windows; one blocked by overage or spend control has none to use.
    wham = () => ({ status: 200, body: { credits: { has_credits: true, unlimited: false, balance: "123.45" }, rate_limit_reset_credits: { available_count: 2, credits: [] } } });
    const credits = await quota("cx");
    assert.deepEqual([credits.state, credits.windows, credits.credits?.balance, credits.resetCount], ["ok", [], "123.45", 2]);
    for (const body of [
      { credits: { has_credits: true, unlimited: false, overage_limit_reached: true, balance: "60822.82" } },
      { spend_control_reached: true, credits: { has_credits: true, unlimited: false, balance: "60822.82" } },
      { rate_limit_reached_type: "workspace_owner_credits_depleted", credits: { has_credits: true, unlimited: false, balance: "60822.82" } },
    ]) {
      wham = () => ({ status: 200, body });
      assert.deepEqual((await quota("cx")).credits, { hasCredits: false, unlimited: false, balance: "60822.82" });
    }
    wham = () => ({ status: 200, body: { credits: { has_credits: true, unlimited: true, balance: null } } });
    assert.equal((await quota("cx")).credits.unlimited, true);
    wham = () => ({ status: 200, body: { credits: { has_credits: false, unlimited: false, balance: "0" }, rate_limit_reset_credits: { available_count: 0 } } });
    const zero = await quota("cx");
    assert.deepEqual([zero.resetCount, zero.credits.balance], [0, "0"]);
    // Each known expiry of the available cards kept, earliest first.
    wham = () => ({ status: 200, body: { rate_limit_reset_credits: { available_count: 4, credits: [
      { status: "available", expires_at: 1_900_200_000 }, { status: "redeemed", expires_at: 1_800_000_000 },
      { status: "available", expires_at: null }, { status: "available", expires_at: 1_900_000_000 }, { status: "available", expires_at: "bad" },
    ] } } });
    const exp = await quota("cx");
    assert.deepEqual([exp.resetCount, exp.resetExpiries], [4, [1_900_000_000_000, 1_900_200_000_000]]);
    // The usage answer giving the count alone: the cards' details asked with the same login; their failing keeps it.
    wham = () => ({ status: 200, body: { rate_limit_reset_credits: { available_count: 2 }, rate_limit: { primary_window: { used_percent: 30 } } } });
    resets = () => ({ status: 200, body: { credits: [{ status: "available", expires_at: "2030-03-17T00:00:00Z" }] } });
    n = asked.length;
    const det = await quota("cx");
    assert.deepEqual([det.resetCount, det.resetExpiries], [2, [Date.parse("2030-03-17T00:00:00Z")]]);
    const dq = since(n).find((r) => r.url.endsWith("/rate-limit-reset-credits"))!;
    assert.deepEqual([dq.headers.authorization, dq.headers["chatgpt-account-id"]], ["Bearer at", "acc"]);
    resets = () => ({ status: 503, body: {} });
    const fallback = await quota("cx");
    assert.deepEqual([fallback.state, fallback.resetCount, fallback.resetExpiries], ["ok", 2, undefined]);
    // A count changed meanwhile: the newer detail's cards; a detail shorter than what the usage said keeps those.
    resets = () => ({ status: 200, body: { available_count: 0, credits: [] } });
    const changed = await quota("cx");
    assert.deepEqual([changed.resetCount, changed.resetExpiries], [0, undefined]);
    const dates = ["2030-03-17T00:00:00Z", "2030-03-19T00:00:00Z"];
    wham = () => ({ status: 200, body: { rate_limit_reset_credits: { available_count: 3, credits: dates.map((expires_at) => ({ status: "available", expires_at })) } } });
    resets = () => ({ status: 200, body: { available_count: 3, credits: [{ status: "available", expires_at: dates[0] }] } });
    assert.deepEqual((await quota("cx")).resetExpiries, dates.map(Date.parse));

    // ── Copilot's premium requests, its plan and credits; an additional budget keeps a spent window usable.
    let copilot: unknown = { copilot_plan: "individual_pro", quota_reset_date: "2027-01-31", quota_snapshots: { premium_interactions: { percent_remaining: 72, quota_remaining: 216, entitlement: 300, unlimited: false } } };
    route["/copilot/user"] = () => ({ status: 200, body: copilot });
    const cp = await quota("cp");
    assert.deepEqual([cp.state, cp.plan, cp.credits], ["ok", "Copilot Pro", { hasCredits: true, unlimited: false, balance: "216 / 300" }]);
    assert.deepEqual(cp.windows.map((w: any) => [w.label, w.kind, w.usedPercent]), [["高级请求", "premium", 28]]);
    const spent = { percent_remaining: 0, quota_remaining: 0, entitlement: 300, unlimited: false };
    copilot = { quota_snapshots: { premium_interactions: { ...spent, overage_permitted: true, overage_count: 12 } } };
    const on = await quota("cp");
    assert.deepEqual([on.credits, on.windows.map((w: any) => w.usedPercent)], [{ hasCredits: true, unlimited: false, balance: "0 / 300", overage: true }, [100]]);
    copilot = { quota_snapshots: { premium_interactions: { ...spent, overage_permitted: false } } };
    assert.deepEqual((await quota("cp")).credits, { hasCredits: false, unlimited: false, balance: "0 / 300" });
    copilot = { quota_snapshots: {} };
    assert.equal((await quota("cp")).state, "unsupported");

    // ── Kimi's windows say their kind by their length, else a limit's or the week's.
    route["/kimi/usages"] = () => ({ status: 200, body: {
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 100, used: 10 } }, { detail: { limit: 10, used: 1 } }],
      usage: { limit: 100, used: 25 },
    } });
    assert.deepEqual((await quota("km")).windows.map((w: any) => [w.label, w.kind, w.minutes]), [["5 小时", "rolling", 300], ["限额", "limit", null], ["每周", "weekly", 10_080]]);

    // ── Grok's billing period says its kind by its length, else by its type.
    const grok = async (config: object) => { writeFileSync(join(ctl, "grok.json"), JSON.stringify({ config })); return (await quota("gk")).windows.map((w: any) => [w.label, w.kind, w.minutes]); };
    assert.deepEqual(await grok({ creditUsagePercent: 12, currentPeriod: { type: "BILLING_PERIOD_TYPE_MONTHLY" } }), [["每月", "monthly", 43_200]]);
    assert.deepEqual(await grok({ creditUsagePercent: 3, currentPeriod: { type: "BILLING_PERIOD_TYPE_WEEKLY" } }), [["每周", "weekly", 10_080]]);
    assert.deepEqual(await grok({ creditUsagePercent: 3, currentPeriod: {} }), [["每月", "monthly", null]]);

    // ── An Antigravity bucket says its kind by its window, its group where its label names one; one in its own words
    // neither.
    const agy = async (groups: object[]) => {
      writeFileSync(join(ctl, "agy.out"), JSON.stringify({ conversation_id: "", status: "SUCCESS", command: { name: "usage", data: { groups } } }) + "\n");
      return quota("ag");
    };
    const kinds = await agy([
      { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5 }, { bucketId: "gemini-daily", remainingFraction: 1 }] },
      { displayName: "Claude / GPT", buckets: [{ bucketId: "3p-monthly", remainingFraction: 0.25 }] },
      { displayName: "Gemini 4 Argon", buckets: [{ bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.9 }] },
    ]);
    assert.deepEqual(kinds.windows.map((w: any) => [w.label, w.kind, w.group, w.minutes, w.scope]), [
      ["5 小时 · Gemini", "rolling", "Gemini", 300, "gemini"],
      ["1 天 · Gemini", "rolling", "Gemini", 1440, "gemini"],
      ["每月 · Claude / GPT", "monthly", "Claude / GPT", 43_200, "3p"],
    ]);
    assert.deepEqual(kinds.scoped.map((w: any) => [w.label, w.kind, w.group, w.scope]), [["每周 · Argon", "weekly", "Argon", "Argon"]]);
    const own = await agy([{ buckets: [{ window: "per request", remainingFraction: 1 }, { remainingFraction: 0.5 }] }]);
    assert.deepEqual(own.windows, [
      { label: "per request", usedPercent: 0, resetsAt: null, minutes: null },
      { label: "限额", kind: "limit", usedPercent: 50, resetsAt: null, minutes: null },
    ]);
  } finally {
    await ep.close();
    await station.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("blackbox HTTP: POST /profiles/:id/quota reads MiniMax, GLM, Claude (renewed under its locks), Codex, Copilot, Kimi, Grok and Antigravity allowances as accounts-quota.test.ts says", { skip, timeout: 120000 }, () => providers);

// accounts.ts `overageCreditsCode` as a chat on the account hears it: a Copilot account whose included requests are
// spent and whose additional budget is on is told as going on its budget, never as credits remaining; a Codex one past
// its windows on credits, unlimited or with a balance. Each chat's turn held under way (the notice goes to the chats
// running on the account as its allowance is read).

const overage = laneB(async () => {
  const route: Record<string, () => { status: number; body: unknown }> = {};
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const key = Object.keys(route).find((k) => (req.url ?? "").startsWith(k));
      const r = key ? route[key]!() : { status: 404, body: {} };
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const clis = fresh("clis");
  const sent = fresh("sent");
  symlinkSync(process.execPath, join(clis, "node"));
  // A Codex app-server whose turns stay under way until interrupted.
  writeFileSync(join(clis, "codex"), `#!/bin/sh
case "$1" in --version) echo "codex-cli 0.200.0"; exit 0 ;; app-server) ;; *) exit 0 ;; esac
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  id=$(printf '%s' "$line" | /usr/bin/sed -n 's/^{"id":\\([^,]*\\),"method".*/\\1/p')
  m=$(printf '%s' "$line" | /usr/bin/sed -n 's/^{\\("id":[^,]*,\\)\\{0,1\\}"method":"\\([^"]*\\)".*/\\2/p')
  tid=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*"threadId":"\\([^"]*\\)".*/\\1/p')
  [ -z "$id" ] && continue
  case "$m" in
    initialize) say '{"id":'"$id"',"result":{"userAgent":"fake-codex/0.200.0 (fake)"}}' ;;
    thread/start|thread/resume) [ -z "$tid" ] && tid="th-$$"; say '{"id":'"$id"',"result":{"thread":{"id":"'"$tid"'"}}}' ;;
    turn/start)
      : > ${sent}/codex
      say '{"id":'"$id"',"result":{"turn":{"id":"tu-1","status":"inProgress","items":[]}}}'
      say '{"method":"turn/started","params":{"threadId":"'"$tid"'","turn":{"id":"tu-1","status":"inProgress","items":[]}}}' ;;
    turn/interrupt)
      say '{"id":'"$id"',"result":{}}'
      say '{"method":"turn/completed","params":{"threadId":"'"$tid"'","turn":{"id":"tu-1","status":"interrupted","items":[]}}}' ;;
    mcpServerStatus/list) say '{"id":'"$id"',"result":{"data":[{"name":"stillfail","runtimeStatus":"connected","tools":{}}],"nextCursor":null}}' ;;
    model/list) say '{"id":'"$id"',"result":{"data":[{"id":"gpt-6.2-sol","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}],"nextCursor":null}}' ;;
    *) say '{"id":'"$id"',"result":{}}' ;;
  esac
done
`, { mode: 0o755 });

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "cp-ov", name: "Copilot 甲", runtime: "copilot", home: "homes/cp-ov", access: { kind: "subscription" } },
      { id: "cx-ov", name: "Codex 乙", runtime: "codex", home: "homes/cx-ov", access: { kind: "subscription" }, models: ["gpt-6.2-sol"] },
    ],
  });
  // GitHub Copilot's SDK as copilot-bridge.mjs drives it, its turns under way until aborted; the release's bridges.
  const sdkDir = join(a.data, "runtimes", "copilot", "node_modules", "@microsoft", "copilot-sdk");
  mkdirSync(join(sdkDir, "dist"), { recursive: true });
  writeFileSync(join(sdkDir, "package.json"), JSON.stringify({ name: "@microsoft/copilot-sdk", version: "9.9.9", type: "module", exports: { ".": { import: "./dist/index.js" } } }));
  writeFileSync(join(sdkDir, "dist", "index.js"), `export const RuntimeConnection = { forSpawnedStdio: (o) => o };
class Session {
  constructor(o, id) { this.sessionId = id; this.o = o; this.rpc = { gitHubAuth: { setCredentials: async () => {} }, history: { compact: async () => ({ success: true }) } }; }
  async send({ mode }) { if (mode === "immediate") return "steer"; (await import("node:fs")).writeFileSync(${JSON.stringify(join(sent, "copilot"))}, ""); this.o.events.onEvent({ type: "assistant.turn_start", data: {} }); return "msg-1"; }
  async setModel() {}
  async abort() { this.o.events.onEvent({ type: "session.idle", data: {} }); }
  async disconnect() {}
}
export class CopilotClient {
  async listModels() { return [{ id: "gpt-fake" }]; }
  async createSession(o) { return new Session(o, "cop-" + process.pid); }
  async resumeSession(id, o) { return new Session(o, id); }
  async stop() {}
}
`);
  const assets = fileURLToPath(new URL("../../../../station/assets/agents/", import.meta.url));
  for (const dir of [join(a.app, "station"), join(a.app, "station", "agents")]) {
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(assets).filter((f) => f.endsWith(".mjs"))) copyFileSync(join(assets, f), join(dir, f));
  }
  mkdirSync(join(a.data, "homes", "cp-ov", "copilot"), { recursive: true });
  writeFileSync(join(a.data, "homes", "cp-ov", "copilot", "github-token"), "gho_fakefakefakefakefakefake");
  mkdirSync(join(a.data, "homes", "cx-ov"), { recursive: true });
  writeFileSync(join(a.data, "homes", "cx-ov", "auth.json"), JSON.stringify({ tokens: { access_token: "at", account_id: "acc" } }));

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = {
    PATH: `${clis}:${binOf("a-reply")}`,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_COPILOT_USER_URL: `${base}/copilot/user`,
    STILLFAIL_CHATGPT_API: `${base}/chatgpt`,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const reset = Date.now() + 86_400_000;
    // Both accounts' allowances read first as within their windows: nothing to tell.
    route["/copilot/user"] = () => ({ status: 200, body: { copilot_plan: "individual_pro", quota_snapshots: { premium_interactions: { percent_remaining: 50, quota_remaining: 150, entitlement: 300, unlimited: false } } } });
    route["/chatgpt/backend-api/wham/usage"] = () => ({ status: 200, body: { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: reset / 1000 } } } });
    const running = async (runtime: string, profile: string) => {
      const made = await ask("POST", "/sessions", { runtime, profile });
      assert.equal(made.status, 200, made.text);
      const thread = made.json.thread.id as number;
      const posted = await ask("POST", `/threads/${thread}/messages`, { text: "hold on" });
      assert.ok(posted.status < 300, posted.text);
      await given(`${runtime}'s turn under way`, () => existsSync(join(sent, runtime)), station.err);
      return thread;
    };
    const notices = async (thread: number) => {
      const r = await ask("GET", `/threads/${thread}/entries`);
      assert.equal(r.status, 200, r.text);
      return (r.json.entries as any[]).filter((e) => e.author_kind === "station" || e.authorKind === "station").map((e) => String(e.text ?? ""));
    };
    assert.equal((await ask("POST", "/profiles/cp-ov/quota", {})).status, 200);
    assert.equal((await ask("POST", "/profiles/cx-ov/quota", {})).status, 200);
    const cpThread = await running("copilot", "cp-ov");
    const cxThread = await running("codex", "cx-ov");

    // Copilot's included requests spent, its additional budget on: told it goes on its budget, once.
    route["/copilot/user"] = () => ({ status: 200, body: { copilot_plan: "individual_pro", quota_reset_date: new Date(reset).toISOString().slice(0, 10), quota_snapshots: { premium_interactions: { percent_remaining: 0, quota_remaining: 0, entitlement: 300, unlimited: false, overage_permitted: true, overage_count: 12 } } } });
    const cp = await ask("POST", "/profiles/cp-ov/quota", {});
    assert.equal(cp.status, 200, cp.text);
    const budget = "账号「Copilot 甲」月度额度已用完，开始使用额外预算";
    await given("the Copilot chat told", async () => (await notices(cpThread)).includes(budget), station.err);
    assert.equal((await ask("POST", "/profiles/cp-ov/quota", {})).status, 200);
    assert.equal((await notices(cpThread)).filter((t) => t === budget).length, 1, "told once a window");
    assert.ok(!(await notices(cpThread)).some((t) => t.includes("积分")), "never as credits remaining");

    // Codex past its window on credits: the balance it has, in the station's words; past its next window on unlimited
    // credits, said as that.
    route["/chatgpt/backend-api/wham/usage"] = () => ({ status: 200, body: { credits: { has_credits: true, unlimited: false, balance: "12.50" }, rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: reset / 1000 } } } });
    assert.equal((await ask("POST", "/profiles/cx-ov/quota", {})).status, 200);
    await given("the Codex chat told its balance", async () => (await notices(cxThread)).includes("账号「Codex 乙」已开始使用积分，当前剩余 12.5 积分"), station.err);
    const next = reset + 18_000_000;
    route["/chatgpt/backend-api/wham/usage"] = () => ({ status: 200, body: { credits: { has_credits: true, unlimited: true, balance: null }, rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: next / 1000 } } } });
    assert.equal((await ask("POST", "/profiles/cx-ov/quota", {})).status, 200);
    await given("the Codex chat told", async () => (await notices(cxThread)).includes("账号「Codex 乙」已开始使用积分（不限额）"), station.err);
  } finally {
    await ep.close();
    await station.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("blackbox HTTP: a chat running on an account past its allowance is told it goes on its additional budget or credits, in the station's words", { skip, timeout: 90000 }, () => overage);

// accounts/index.ts `claudeToken` (HANDED_MARGIN_MS) and agents/claude.ts `open` as a chat starts on a Claude
// subscription: its login renewed first where it lasts less than an hour, the token it has given where the renewal
// fails (still lasting, or refused and kept: Claude Code is never left to touch the file), the renewed one handed to
// the process. The process says the token it was given (`tokens`), then answers as the other suites' Claude does.
const handed = laneC(async () => {
  const asked: { method: string; body: string }[] = [];
  let answer: () => { status: number; body: unknown } = () => ({ status: 500, body: {} });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/token") asked.push({ method: req.method ?? "", body: Buffer.concat(chunks).toString("utf8") });
      const r = req.url === "/token" ? answer() : { status: 404, body: {} };
      res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const out = fresh("tokens");
  const reply = binOf("a-reply");
  const clis = fresh("clis");
  // (a message saying `go-silent` is answered after 4 s with no state: the station nudges the turn on)
  const fake = readFileSync(join(reply, "claude"), "utf8").replace("  /usr/bin/curl", `  case "$line" in *go-silent*) /bin/sleep 4; say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'; say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"quiet"}'; continue ;; esac\n  /usr/bin/curl`);
  assert.ok(fake.includes("go-silent"), "the stand-in patched");
  writeFileSync(join(clis, "claude-fake"), fake, { mode: 0o755 });
  writeFileSync(join(clis, "claude"), `#!/bin/sh\n[ "$1" = --version ] && exit 1\ncase " $* " in *" --session-id "*|*" --resume "*) printf '%s\\n' "$CLAUDE_CODE_OAUTH_TOKEN" >> ${out}/given ;; esac\nexec ${join(clis, "claude-fake")} "$@"\n`, { mode: 0o755 });

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "zh", profiles: [
    { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
    { id: "mc", name: "Claude machine", runtime: "claude", home: "homes/mc", machine: true, access: { kind: "subscription" } },
    { id: "mc2", name: "Claude machine 2", runtime: "claude", home: "homes/mc2", machine: true, access: { kind: "subscription" } },
    { id: "mc3", name: "Claude machine 3", runtime: "claude", home: "homes/mc3", machine: true, access: { kind: "subscription" } },
    { id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "subscription" } },
  ] });
  const home = join(a.data, "homes", "cc");
  mkdirSync(home, { recursive: true });
  // (the machine's own login: its HOME's ~/.claude)
  const machineHome = fresh("machine-home");
  mkdirSync(join(machineHome, ".claude"), { recursive: true });
  const login = (token: string, expiresAt: number, dir = home) => writeFileSync(join(dir, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: token, refreshToken: "refresh-" + token, expiresAt, scopes: ["user:profile", "user:inference"], subscriptionType: "max" },
  }));
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = {
    PATH: `${clis}:${reply}`,
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_CLAUDE_TOKEN_URL: `${base}/token`,
    STILLFAIL_ANTHROPIC_API: `${base}/anth`,
    HOME: machineHome,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    // (a line each process, an empty one for a process given no token)
    const given_ = () => { try { return readFileSync(join(out, "given"), "utf8").split("\n").slice(0, -1); } catch { return []; } };
    // A new chat told something: the token its process was given, once it answered.
    const started = async (profile = "cc") => {
      const before = given_().length;
      const made = await ask("POST", "/sessions", { runtime: "claude", profile });
      assert.equal(made.status, 200, made.text);
      const thread = made.json.thread.id as number;
      const sent = await ask("POST", `/threads/${thread}/messages`, { text: "hello" });
      assert.ok(sent.status < 300, sent.text);
      const entries = async () => ((await ask("GET", `/threads/${thread}/entries`)).json?.entries ?? []) as any[];
      await given("the chat answered", async () => (await entries()).some((e) => String(e.text ?? "").startsWith("a-reply-")), async () => `${JSON.stringify((await entries()).map((e) => e.text))}; ${station.err()}`);
      // Its reply is posted before its turn ends: what asks the session idle (a compaction) waits for the turn ended
      // and the session no longer running, written after the turn was let go.
      const key = made.json.key as string;
      const shown = () => ask("GET", `/sessions/${encodeURIComponent(key)}`);
      await given("the turn finished", async () => {
        const r = await shown();
        const d = r.json;
        return r.status === 200 && d?.session?.running === false && Array.isArray(d?.turns) && d.turns.length > 0 && d.turns.every((t: any) => t.endedAt != null);
      }, async () => `${(await shown()).text}; ${station.err()}`);
      assert.equal(given_().length, before + 1, `one process started: ${JSON.stringify(given_())}`);
      return { key, token: given_().at(-1), said: (await entries()).map((e) => String(e.text ?? "")) };
    };

    // ① Run out: renewed once before the process starts, the new token handed to it and kept in its file.
    login("old", Date.now() - 60_000);
    answer = () => ({ status: 200, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800, scope: "user:profile user:inference" } });
    const renewed = await started();
    assert.equal(renewed.token, "new");
    assert.equal(asked.length, 1, "renewed once");
    assert.match(asked[0]!.body, /"refresh_token":"refresh-old"/);
    assert.equal(JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8")).claudeAiOauth.accessToken, "new");
    // Lasting the hour: given as it is, nothing asked.
    assert.equal((await started()).token, "new");
    assert.equal(asked.length, 1);

    // ② Lasting under the hour, its provider in trouble: the token it has (still lasting) given, the chat started.
    login("near", Date.now() + 30 * 60_000);
    answer = () => ({ status: 503, body: { error: { message: "overloaded" } } });
    asked.length = 0;
    assert.equal((await started()).token, "near");
    assert.equal(asked.length, 1, "renewal tried first");

    // ③ Run out and its renewal refused: Claude Code is given the token kept (agents/claude.ts: a refused renewal hands
    // the kept access token, so it never touches or deletes the file), never a station's own error in the chat.
    login("dead", Date.now() - 60_000);
    answer = () => ({ status: 400, body: { error: "invalid_grant", error_description: "Refresh token revoked" } });
    asked.length = 0;
    const refused = await started();
    assert.equal(refused.token, "dead");
    assert.equal(asked.length, 1);
    assert.ok(!refused.said.some((t) => t.includes("session credential")), JSON.stringify(refused.said));

    // The machine's own login, run out: renewed in its ~/.claude as a profile's is, the new token handed.
    login("m-old", Date.now() - 60_000, join(machineHome, ".claude"));
    answer = () => ({ status: 200, body: { access_token: "m-new", refresh_token: "refresh-m-new", expires_in: 28800, scope: "user:profile user:inference" } });
    asked.length = 0;
    assert.equal((await started("mc")).token, "m-new");
    assert.equal(asked.length, 1);
    assert.match(asked[0]!.body, /"refresh_token":"refresh-m-old"/);
    // Started again and again: what was read of it given, its login neither renewed nor read again.
    asked.length = 0;
    for (let i = 0; i < 3; i++) assert.equal((await started("mc")).token, "m-new");
    assert.equal(asked.length, 0);

    // The machine's login not read yet (another profile on it): its session's warming starts no process signed out,
    // and one is started once it was read, on its token.
    {
      const made = await ask("POST", "/sessions", { runtime: "claude", profile: "mc2" });
      assert.equal(made.status, 200, made.text);
      const before = given_().length;
      await ask("POST", `/sessions/${made.json.key}/warm`, {});
      await given("warmed on its login", async () => {
        await ask("POST", `/sessions/${made.json.key}/warm`, {});
        return given_().length > before;
      }, station.err);
      assert.deepEqual(given_().slice(before), ["m-new"], "never a process without its token");
    }

    // A turn's nudge (it ended saying nothing) started while the machine's login came due: waits for its renewal, then
    // runs on the renewed token, never failed for it nor signed out.
    {
      const made = await ask("POST", "/sessions", { runtime: "claude", profile: "mc3" });
      assert.equal(made.status, 200, made.text);
      const thread = made.json.thread.id as number;
      login("m-near", Date.now() + 3_600_000 + 3_000, join(machineHome, ".claude"));
      answer = () => ({ status: 200, body: { access_token: "m-nudge", refresh_token: "refresh-m-nudge", expires_in: 28800, scope: "user:profile user:inference" } });
      asked.length = 0;
      const before = given_().length;
      const sent = await ask("POST", `/threads/${thread}/messages`, { text: "go-silent" });
      assert.ok(sent.status < 300, sent.text);
      const entries = async () => ((await ask("GET", `/threads/${thread}/entries`)).json?.entries ?? []) as any[];
      await given("the nudged turn answered", async () => (await entries()).some((e) => String(e.text ?? "").startsWith("a-reply-")), async () => `${JSON.stringify((await entries()).map((e) => e.text))} ${JSON.stringify(given_().slice(before))}; ${station.err()}`, 40_000);
      const tokens = given_().slice(before);
      assert.equal(tokens[0], "m-near", "the turn on the login as it was");
      assert.equal(tokens.at(-1), "m-nudge", "the nudge on the renewed one");
      assert.ok(!tokens.includes(""), "no process signed out");
      assert.equal(asked.length, 1, "renewed once");
      assert.ok(!(await entries()).some((e) => /being read|login was not read/.test(String(e.text ?? ""))), "never failed for it");
    }

    // A compaction asked while its login is due: answered, never refused for it, and done on the renewed login.
    {
      const home2 = join(a.data, "homes", "cc2");
      mkdirSync(home2, { recursive: true });
      login("c2-long", Date.now() + 5 * 3_600_000, home2);
      const chat = await started("cc2");
      assert.equal(chat.token, "c2-long");
      login("c2-near", Date.now() + 30 * 60_000, home2);
      answer = () => ({ status: 200, body: { access_token: "c2-new", refresh_token: "refresh-c2-new", expires_in: 28800, scope: "user:profile user:inference" } });
      asked.length = 0;
      const prompts = () => readdirSync(env.FAKE_OUT).filter((f) => f.startsWith("prompt-")).map((f) => readFileSync(join(env.FAKE_OUT, f), "utf8"));
      const compacted = await ask("POST", `/sessions/${chat.key}/compact`, {});
      assert.equal(compacted.status, 200, compacted.text);
      // (its process kept warm since the chat's turn takes it: what matters is the login renewed first, then the turn)
      await given("compacted once its login was renewed", () => asked.length === 1 && prompts().some((t) => t.includes("/compact")), station.err);
      assert.ok(given_().every((t) => t !== ""), "no process signed out");
    }
  } finally {
    await ep.close();
    await station.stop();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("blackbox HTTP: a chat on a Claude subscription starts on its login renewed within the hour, or on the token it has where the renewal fails", { skip, timeout: 120000 }, () => handed);
