// Black-box HTTP member-door parity tests (Batch 9B): accounts & profile routes
// (corresponds to station/test/accounts-routes.test.ts: PUT /profiles/:id disable/re-enable
// without losing key, withheld workspace scoping for joined workspaces, PUT /auto-chats,
// PUT /runtimes disable/enable runtime refusing disabled runtime on POST /sessions, and RBAC; then those of its cases
// whose assertions the binary can be asked, with each case's name above its part, and the profile switches)
// against `stillfail-station-pion`. What it cannot ask is the manifest's `missing_assertions`.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, type Launched } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// The cases run at once in lanes, at most `CASES_AT_ONCE` of them (each runs one station at a time, so as many
/// stations): a case's test waits for its lane alone, so the suite takes about its longest lanes' time, not every
/// case's. (A lane's failure is its case's, said when its test is reached.)
const CASES_AT_ONCE = 3;
let casesFree = CASES_AT_ONCE;
const caseWaiters: (() => void)[] = [];
const takeCase = () => new Promise<void>((resolve) => { if (casesFree > 0) { casesFree--; resolve(); } else caseWaiters.push(resolve); });
const giveCase = () => { const next = caseWaiters.shift(); if (next) next(); else casesFree++; };
const lane = (f: () => Promise<void>): Promise<void> | null => {
  if (skip) return null;
  const run = (async () => { await takeCase(); try { await f(); } finally { giveCase(); } })();
  run.catch(() => {});
  return run;
};

const case1 = lane(async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "openai-api", key: "sk-openai-fixture-key" }, models: ["gpt-6"] },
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
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && joinedOwner.helloReply.ok);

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

    // 1. Disable and re-enable an API key profile without losing its key.
    assert.equal((await ask(homeMember, "PUT", "/profiles/cc", { enabled: false })).status, 403);
    const dis = await ask(homeOwner, "PUT", "/profiles/cc", { enabled: false });
    assert.equal(dis.status, 200, dis.text);
    const cfgAfterDis = readJson(join(a.data, "config.json"));
    const ccDis = cfgAfterDis?.profiles?.find((x: any) => x.id === "cc");
    assert.equal(ccDis?.enabled, false);
    assert.equal(ccDis?.access?.key, "sk-ant-fixture-key");

    const en = await ask(homeOwner, "PUT", "/profiles/cc", { enabled: true });
    assert.equal(en.status, 200, en.text);
    // (on again, config.json says no `enabled` at all, as Node's putProfile writes only `enabled: false`)
    assert.equal("enabled" in readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === "cc"), false);

    // 2. Withheld workspace editing: withholding w2 marks profile serves=false in w2 overview & refuses session creation in w2.
    const wh = await ask(homeOwner, "PUT", "/profiles/cx", { withheld: ["w2"] });
    assert.equal(wh.status, 200, wh.text);
    const w2Ov = await ask(joinedOwner, "GET", "/overview");
    assert.equal(w2Ov.status, 200, w2Ov.text);
    const w2Cx = (w2Ov.json?.profiles ?? []).find((x: any) => x.id === "cx");
    const w2Cc = (w2Ov.json?.profiles ?? []).find((x: any) => x.id === "cc");
    assert.equal(w2Cx?.serves, false, `w2 cx must have serves=false: ${w2Ov.text}`);
    assert.equal(w2Cc?.serves, true, `w2 cc must have serves=true: ${w2Ov.text}`);
    const w2Refused = await ask(joinedOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(w2Refused.status, 400, `w2 must not start session on withheld profile cx: ${w2Refused.text}`);

    // Clear withheld back to null.
    const unwh = await ask(homeOwner, "PUT", "/profiles/cx", { withheld: null });
    assert.equal(unwh.status, 200, unwh.text);

    // 3. PUT /auto-chats: member 403, invalid payload 400, owner toggle persisted.
    assert.equal((await ask(homeMember, "PUT", "/auto-chats", { enabled: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/auto-chats", { enabled: "nope" })).status, 400);
    const acOff = await ask(homeOwner, "PUT", "/auto-chats", { enabled: false });
    assert.equal(acOff.status, 200, acOff.text);
    const acOn = await ask(homeOwner, "PUT", "/auto-chats", { enabled: true });
    assert.equal(acOn.status, 200, acOn.text);

    // 4. PUT /runtimes: disabling codex refuses new codex session; re-enabling allows it.
    assert.equal((await ask(homeMember, "PUT", "/runtimes", { runtime: "codex", enabled: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "not-a-runtime", enabled: false })).status, 400);
    const rtDis = await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: false });
    assert.equal(rtDis.status, 200, rtDis.text);
    const refusedCodex = await ask(homeOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(refusedCodex.status, 400, refusedCodex.text);

    const rtEn = await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: true });
    assert.equal(rtEn.status, 200, rtEn.text);
    const allowedCodex = await ask(homeOwner, "POST", "/sessions", { runtime: "codex", profile: "cx", model: "gpt-6" });
    assert.equal(allowedCodex.status, 200, allowedCodex.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: POST /profiles, env/access edits, borrowed guards & check persistence across restart
  {
    const kimiAuthHeaders: string[] = [];
    const providerServer = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "custom-model-a" }, { id: "custom-model-b" }] }));
        return;
      }
      if (req.url === "/v1/usages") {
        kimiAuthHeaders.push(String(req.headers.authorization ?? ""));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ usage: { limit: "100", remaining: "70", resetTime: new Date(Date.now() + 3600_000).toISOString() }, limits: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => providerServer.listen(0, "127.0.0.1", r));
    const providerBase = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/v1`;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [
        { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
        { id: "kimi-oauth", name: "Kimi OAuth", runtime: "claude", home: "homes/kimi-oauth", access: { kind: "api-provider", provider: "kimi-code", login: true }, models: ["kimi-k2"] },
        { id: "borrowed-cc", name: "Borrowed", runtime: "claude", home: "homes/borrowed-cc", access: { kind: "subscription" }, share: { borrowed: true, host: "remote-station-1", id: "remote-p1" } },
      ],
    });
    mkdirSync(join(a.data, "homes/kimi-oauth"), { recursive: true });
    writeFileSync(join(a.data, "homes/kimi-oauth/kimi-code.token"), "old-kimi-oauth-token\n");
    const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
    const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
    const p = await plane(() => ({ ...membership, workspaces: [] }));
    mkdirSync(join(a.data, "mesh"), { recursive: true });
    writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

    const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_KIMI_API: providerBase };
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

    let createdId = "";
    try {
      const station1 = await launch(a.data, a.app, env);
      const eps1 = [await bound()];
      try {
        const port = await given("mesh listening", () => station1.meshPort(), station1.err);
        await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station1.err);
        const owner = await openAdminConn(eps1[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps1[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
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

        // 1. POST /profiles creates a custom api-provider profile and probes /v1/models.
        const made = await ask("POST", "/profiles", {
          name: "My Custom",
          access: { kind: "api-provider", provider: "custom", key: "k-custom-1", endpoint: providerBase, protocol: "chat_completions" },
        });
        assert.equal(made.status, 200, made.text);
        createdId = made.json?.id ?? "";
        assert.ok(createdId.length > 0, made.text);
        const chk = await ask("POST", `/profiles/${encodeURIComponent(createdId)}/check`, {});
        assert.equal(chk.status, 200, chk.text);
        assert.equal(chk.json?.check?.state ?? chk.json?.state, "ok", chk.text);

        // 2. Profile env patch: set FOO & BAZ, remove BAZ with null while omitted FOO stays; invalid name "BAD NAME" returns 400 leaving config untouched.
        const envSet = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, { env: { FOO: "bar", BAZ: "qux" } });
        assert.equal(envSet.status, 200, envSet.text);
        assert.deepEqual(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.env, { FOO: "bar", BAZ: "qux" });
        const envDel = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, { env: { BAZ: null } });
        assert.equal(envDel.status, 200, envDel.text);
        assert.deepEqual(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.env, { FOO: "bar" });
        const badEnvName = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, { env: { "BAD NAME": "x" } });
        assert.equal(badEnvName.status, 400, badEnvName.text);
        assert.deepEqual(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.env, { FOO: "bar" });

        // 3. Editing access with only `{ kind, endpoint }` preserves on-disk key, provider & protocol;
        //    editing with blank key on same kind keeps key; changing kind refuses carrying old key;
        //    switching to subscription with blank key omits `key` completely.
        const editEndpointOnly = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, {
          access: { kind: "api-provider", endpoint: providerBase },
        });
        assert.equal(editEndpointOnly.status, 200, editEndpointOnly.text);
        const accAfterEp = readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.access;
        assert.equal(accAfterEp?.key, "k-custom-1", "omitted key must be preserved on endpoint edit");
        assert.equal(accAfterEp?.provider, "custom", "omitted provider must be preserved on endpoint edit");
        assert.equal(accAfterEp?.protocol, "chat_completions", "omitted protocol must be preserved on endpoint edit");

        const keepKey = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, {
          access: { kind: "api-provider", provider: "custom", key: "", endpoint: providerBase, protocol: "chat_completions" },
        });
        assert.equal(keepKey.status, 200, keepKey.text);
        assert.equal(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.access?.key, "k-custom-1");

        const badKind = await ask("PUT", `/profiles/${encodeURIComponent(createdId)}`, {
          access: { kind: "anthropic-api", key: "" },
        });
        assert.equal(badKind.status, 400, badKind.text);
        assert.equal(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === createdId)?.access?.kind, "api-provider");

        // Switching cc (anthropic-api) to subscription with blank key succeeds and omits `key` from access.
        const toSub = await ask("PUT", "/profiles/cc", { access: { kind: "subscription", key: "" } });
        assert.equal(toSub.status, 200, toSub.text);
        const ccAccAfter = readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === "cc")?.access;
        assert.equal(ccAccAfter?.kind, "subscription");
        assert.equal("key" in (ccAccAfter ?? {}), false, `subscription access must omit key, got ${JSON.stringify(ccAccAfter)}`);

        // Replacing an OAuth-logged-in Kimi profile's credentials with an explicit API key (even when the PUT payload
        // still carries `login: true`) clears `login: true` so quota probes authenticate with the new API key instead of
        // the old kimi-code.token file.
        const kimiKeyEdit = await ask("PUT", "/profiles/kimi-oauth", { access: { kind: "api-provider", login: true, key: "sk-kimi-explicit-key" } });
        assert.equal(kimiKeyEdit.status, 200, kimiKeyEdit.text);
        const kimiAccAfter = readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === "kimi-oauth")?.access;
        assert.equal(kimiAccAfter?.key, "sk-kimi-explicit-key");
        assert.equal(kimiAccAfter?.provider, "kimi-code");
        assert.notEqual(kimiAccAfter?.login, true, `explicit key must clear login: true, got ${JSON.stringify(kimiAccAfter)}`);
        const kimiQuota = await ask("POST", "/profiles/kimi-oauth/quota", {});
        assert.equal(kimiQuota.status, 200, kimiQuota.text);
        assert.ok(kimiAuthHeaders.includes("Bearer sk-kimi-explicit-key"), `expected quota probe to use new explicit key, got ${JSON.stringify(kimiAuthHeaders)}`);
        assert.equal(kimiAuthHeaders.includes("Bearer old-kimi-oauth-token"), false, `quota probe must not use old oauth token: ${JSON.stringify(kimiAuthHeaders)}`);

        // 4. Borrowed profile guards: editing withheld or login-token on a borrowed profile is refused with exact 409.
        const borWh = await ask("PUT", "/profiles/borrowed-cc", { withheld: ["w1"] });
        assert.equal(borWh.status, 409, borWh.text);
        const borTok = await ask("POST", "/profiles/borrowed-cc/login-token", { token: "sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_bbbb-cccc" });
        assert.equal(borTok.status, 409, borTok.text);
      } finally {
        await Promise.all(eps1.map((e) => e.close()));
        await station1.stop();
      }

      // 5. Restart station and verify persisted profile check is immediately visible in GET /overview.
      const station2 = await launch(a.data, a.app, env);
      const eps2 = [await bound()];
      try {
        const port = await given("mesh listening 2", () => station2.meshPort(), station2.err);
        await given("online 2", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station2.err);
        const owner = await openAdminConn(eps2[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps2[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
        assert.ok(owner.helloReply.ok);
        const r = await adminRaw(owner.conn, "GET", "/overview", { "stillfail-lang": "en" });
        assert.equal(r.status, 200);
        const ov = JSON.parse(r.body.toString("utf8"));
        const found = (ov.profiles ?? []).find((x: any) => x.id === createdId);
        assert.ok(found, `persisted profile ${createdId} missing after restart`);
        assert.equal(found.check?.state, "ok", JSON.stringify(found));
      } finally {
        await Promise.all(eps2.map((e) => e.close()));
        await station2.stop();
      }
    } finally {
      providerServer.closeAllConnections();
      await new Promise<void>((r) => providerServer.close(() => r()));
    }
  }
});
test("blackbox HTTP: PUT /profiles/:id (enabled, withheld), PUT /auto-chats & PUT /runtimes enforce RBAC and config persistence", { skip, timeout: 60000 }, async () => { await case1; });

const case2 = lane(async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const host = "6".repeat(64);
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value", ANTHROPIC_BASE_URL: "https://example" } },
      { id: "cx", runtime: "codex", home: "homes/cx" },
      { id: "wd", runtime: "claude", home: "homes/wd", withheld: ["w2"] },
      { id: "stale", runtime: "claude", home: "homes/stale", enabled: false, withheld: ["w1"] },
      { id: "bx1", runtime: "codex", home: "homes/bx1", access: { kind: "subscription" }, enabled: false, share: { id: "s1", borrowed: true, host, hostOff: true, workspaces: ["w1"] } },
      { id: "bx2", runtime: "codex", home: "homes/bx2", access: { kind: "subscription" }, enabled: false, share: { id: "s2", borrowed: true, host, workspaces: ["w1"] } },
      { id: "only-pi", runtime: "pi", home: "homes/only-pi", env: { OPENAI_API_KEY: "sk-pi" } },
      { id: "wc", runtime: "claude", home: "homes/wc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value" } },
      { id: "wx", runtime: "codex", home: "homes/wx" },
      { id: "wh", runtime: "claude", home: "homes/wh" },
      { id: "ag", runtime: "agy", home: "homes/ag", access: { kind: "subscription" } },
      { id: "sh-cue", runtime: "claude", access: { kind: "subscription" }, home: "homes/sh-cue", share: { id: "sh-cue", borrowed: true, host, email: "cue@example.com", workspaces: ["w1", "w2"] } },
    ],
    connects: [{ id: "ds", kind: "slack", mode: "multi-session", bind: { runtime: "pi" }, slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T0", name: "Acme" }, botName: "ember" } }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [
      { workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] },
      { workspace: "w3", workspace_name: "Third", name: "a", peers, revocations: [] },
    ],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const providerServer = createServer((req, res) => {
    res.writeHead(req.url === "/v1/models" ? 200 : 404, { "content-type": "application/json" });
    res.end(req.url === "/v1/models" ? JSON.stringify({ data: [{ id: "model-a" }] }) : "{}");
  });
  await new Promise<void>((r) => providerServer.listen(0, "127.0.0.1", r));
  const providerBase = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/v1`;
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:1" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "owner@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m", email: "dev@example.com" }));
    const joinedMember = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "member", { sub: "u-jm", email: "mem@example.com" }));
    const joinedAdmin = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "admin", { sub: "u-ja", email: "guest@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && joinedMember.helloReply.ok && joinedAdmin.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown): Promise<[number, any]> => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "zh",
        // (a core of now: every runtime and profile services read, so the overview is projected for none from before)
        "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot,kiro",
        "stillfail-profile-services": "1",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = text;
      try { json = JSON.parse(text); } catch {}
      return [r.status, json];
    };
    const configText = () => readFileSync(join(a.data, "config.json"), "utf8");
    const raw = () => JSON.parse(configText());
    const profile = (id: string) => raw().profiles.find((x: any) => x.id === id);
    const view = async (c: typeof homeOwner, id: string) => {
      const [status, ov] = await ask(c, "GET", "/overview");
      assert.equal(status, 200, JSON.stringify(ov));
      return (ov.profiles ?? []).find((x: any) => x.id === id);
    };
    // (the error words a refusal says, past any code a newer core reads beside them)
    const said = (r: [number, any]) => [r[0], { error: r[1]?.error }];

    // "invalid edits are refused and leave the config unchanged"
    const before = configText();
    assert.deepEqual(said(await ask(homeOwner, "DELETE", "/profiles/nope")), [400, { error: "unknown profile nope" }]);
    assert.equal(configText(), before);

    // "a profile in use is deleted all the same, even the last of its runtime a connect runs"
    assert.equal((await ask(homeOwner, "DELETE", "/profiles/only-pi"))[0], 200);
    assert.equal(profile("only-pi"), undefined);
    assert.equal(await view(homeOwner, "only-pi"), undefined);

    // "OpenAI fast defaults off, survives other edits and can be turned off"
    assert.equal(profile("cx").fast, undefined);
    assert.equal((await view(homeOwner, "cx")).fast, null, "only a ChatGPT subscription has it");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { fast: true, access: { kind: "subscription" } }))[0], 200);
    assert.equal(profile("cx").fast, true);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { name: "OpenAI" }))[0], 200);
    assert.equal((await view(homeOwner, "cx")).fast, true);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { fast: false }))[0], 200);
    assert.equal((await view(homeOwner, "cx")).fast, false);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/profiles/cx", { fast: "yes" })), [400, { error: "fast must be a boolean" }]);

    // "an Anthropic key on Claude Code has a Fast default too; a Claude Code profile on its own variables does not"
    assert.equal((await view(homeOwner, "cc")).fast, null);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cc", { fast: true, access: { kind: "anthropic-api", key: "sk-ant-1" } }))[0], 200);
    assert.equal((await view(homeOwner, "cc")).fast, true);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cc", { fast: false }))[0], 200);
    assert.equal((await view(homeOwner, "cc")).fast, false);

    // "PUT /profiles/:id enabled is the managers' alone, so a member cannot clear a manager's withheld by turning it off and on"
    assert.equal((await ask(joinedMember, "PUT", "/profiles/wd", { enabled: false }))[0], 403);
    assert.equal((await ask(joinedMember, "PUT", "/profiles/wd", { enabled: true }))[0], 403);
    assert.notEqual(profile("wd").enabled, false);
    assert.deepEqual(profile("wd").withheld, ["w2"]);
    assert.equal((await view(joinedMember, "wd")).serves, false);

    // "PUT /profiles/:id enabled: true on a disabled profile with a stale withheld turns it on everywhere"
    assert.equal((await view(homeOwner, "stale")).withheld, undefined);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/stale", { enabled: true }))[0], 200);
    assert.notEqual(profile("stale").enabled, false);
    assert.equal(profile("stale").withheld, undefined);
    assert.equal((await view(homeOwner, "stale")).serves, true);
    assert.equal((await view(joinedAdmin, "stale")).serves, true);

    // "a copy its host disabled stays disabled as it is used again here, said so or placed before that was said"
    for (const id of ["bx1", "bx2"]) {
      assert.equal((await ask(homeOwner, "PUT", `/profiles/${id}`, { enabled: true }))[0], 200);
      assert.equal((await view(homeOwner, id)).enabled, false, `its host disabled ${id}: using it again is the host's to say`);
      assert.equal((await ask(homeOwner, "PUT", `/profiles/${id}`, { enabled: false }))[0], 200);
      assert.equal(profile(id).share.paused, true);
      assert.equal((await view(homeOwner, id)).enabled, false);
      assert.equal((await ask(homeOwner, "PUT", `/profiles/${id}`, { enabled: true }))[0], 200);
      assert.equal((await view(homeOwner, id)).enabled, false, "paused here and ended: still its host's disabling");
    }

    // "automatic archiving is for a workspace manager to change"
    assert.deepEqual(said(await ask(homeMember, "PUT", "/archiving", { days: 2, slackDays: 3, reviewed: true })), [403, { error: "只有 workspace 管理员能修改自动归档" }]);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/archiving", { days: -1, slackDays: 3, reviewed: true })), [400, { error: "自动归档的设置不正确：天数要在 0 到 365 之间" }]);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/archiving", { days: 2, slackDays: 3 })), [400, { error: "自动归档的设置不正确：天数要在 0 到 365 之间" }]);
    assert.equal((await ask(homeOwner, "PUT", "/archiving", { days: 2, slackDays: 5, reviewed: true }))[0], 200);
    assert.deepEqual([raw().autoArchiveDays, raw().slackArchiveDays, raw().autoArchiveReviewed], [2, 5, true]);

    // "automatic chat allowlist is opt-in and for a workspace manager to change"
    assert.deepEqual(said(await ask(homeMember, "PUT", "/auto-chats", { enabled: true })), [403, { error: "只有 workspace 管理员能修改自动分配白名单" }]);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/auto-chats", { enabled: "yes" })), [400, { error: "自动分配白名单的设置不正确" }]);
    assert.equal((await ask(homeOwner, "PUT", "/auto-chats", { enabled: true }))[0], 200);
    assert.equal(raw().acceptAutoChats, true);
    assert.equal((await ask(homeOwner, "PUT", "/auto-chats", { enabled: false }))[0], 200);
    assert.equal(raw().acceptAutoChats, false);

    // "disabling runtimes is for a workspace manager and filters profile runtimes"
    assert.deepEqual(said(await ask(homeMember, "PUT", "/runtimes", { runtime: "codex", enabled: false })), [403, { error: "只有 workspace 管理员能停用或启用运行时" }]);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/runtimes", { runtime: "nope", enabled: false })), [400, { error: "runtime 开关参数不正确" }]);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: "no" })), [400, { error: "runtime 开关参数不正确" }]);
    // (a key on a provider whose endpoints speak chat completions alone, as Groq's do: Groq's own address is not one a
    // test can stand in for, so a custom one at a local stand-in is made)
    const made = await ask(homeOwner, "POST", "/profiles", { access: { kind: "api-provider", provider: "custom", key: "gsk-123456", endpoint: providerBase, protocol: "chat_completions" } });
    assert.equal(made[0], 200, JSON.stringify(made[1]));
    const groq = made[1].id;
    assert.deepEqual((await view(homeOwner, groq)).runtimes, ["dsh", "pi"]);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "dsh", enabled: false }))[0], 200);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: false }))[0], 200);
    assert.deepEqual(raw().disabledRuntimes, ["codex", "dsh"]);
    assert.deepEqual((await view(homeOwner, groq)).runtimes, ["pi"]);
    const cxOff = await view(homeOwner, "cx");
    assert.deepEqual([cxOff.runtimes, cxOff.runtime], [[], "codex"]);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "dsh", enabled: true }))[0], 200);
    assert.deepEqual(raw().disabledRuntimes, ["codex"]);
    assert.deepEqual((await view(homeOwner, groq)).runtimes, ["dsh", "pi"]);
    assert.equal((await ask(homeOwner, "PUT", "/runtimes", { runtime: "codex", enabled: true }))[0], 200);
    assert.equal(raw().disabledRuntimes, undefined);
    assert.deepEqual((await view(homeOwner, "cx")).runtimes, ["codex"]);

    // "a profile serves every workspace the station joined but those withheld from it; a joined workspace's members do all its own do"
    assert.deepEqual((await view(homeOwner, "wc")).workspaces, ["w2", "w3"], "by default, all of them");
    assert.equal((await ask(homeMember, "PUT", "/profiles/wc", { workspaces: ["w3"] }))[0], 403);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { workspaces: ["../x"] }))[0], 400);
    assert.equal((await ask(joinedAdmin, "PUT", "/profiles/wc", { workspaces: ["w3", "w3"] }))[0], 200, "a joined workspace's admin sets it as the home one's do");
    assert.deepEqual(profile("wc").withheld, ["w2"]);
    assert.equal((await ask(joinedMember, "PUT", "/profiles/wc", { name: "Claude" }))[0], 200);
    assert.deepEqual(profile("wc").withheld, ["w2"], "kept through other edits, theirs too");
    assert.deepEqual((await view(homeOwner, "wc")).workspaces, ["w3"]);
    const seenWc = await view(joinedAdmin, "wc");
    const seenWx = await view(joinedAdmin, "wx");
    assert.deepEqual([[seenWc.id, seenWc.workspaces], [seenWx.id, seenWx.workspaces]], [["wc", ["w3"]], ["wx", ["w2", "w3"]]]);
    assert.equal(seenWc.access.key, (await view(homeOwner, "wc")).access.key);
    assert.notEqual(seenWc.home, "");
    assert.equal((await ask(joinedAdmin, "POST", "/profiles/wc/check", {}))[0], 200);
    assert.equal((await ask(joinedAdmin, "POST", "/profiles/wx/quota", {}))[0], 200);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { workspaces: ["w2", "w3"] }))[0], 200);
    assert.equal(profile("wc").withheld, undefined, "all given back takes it back");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { workspaces: null }))[0], 200);
    assert.deepEqual(profile("wc").withheld, ["w2", "w3"], "null: the home workspace's only");
    assert.equal((await ask(joinedAdmin, "DELETE", "/profiles/wx"))[0], 200);

    // "PUT /profiles/:id withheld edits affect owned profiles in home or joined workspaces and leave borrowed copies to
    // the host" (all but the sessions moved off, which hub.profileGone is told)
    assert.equal((await ask(joinedMember, "PUT", "/profiles/wh", { withheld: ["w1"] }))[0], 403);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: ["../bad"] }))[0], 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: ["w1"], workspaces: ["w2"] }))[0], 400);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: ["w1"] }))[0], 200);
    assert.deepEqual(profile("wh").withheld, ["w1"]);
    assert.equal((await view(homeOwner, "wh")).serves, false);
    assert.deepEqual((await view(homeOwner, "wh")).withheld, ["w1"]);
    assert.equal((await view(joinedAdmin, "wh")).serves, true);
    assert.equal((await view(joinedMember, "wh")).withheld, undefined, "a member sees their own workspace alone withheld");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { workspaces: ["w3"] }))[0], 200);
    assert.deepEqual(profile("wh").withheld, ["w1", "w2"], "a legacy workspaces edit keeps the home one withheld");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: [] }))[0], 200);
    assert.equal(profile("wh").withheld, undefined);
    assert.equal((await view(homeOwner, "wh")).serves, true);
    assert.equal((await ask(joinedAdmin, "PUT", "/profiles/sh-cue", { withheld: ["w2"] }))[0], 409);
    assert.equal(profile("sh-cue").withheld, undefined);
    assert.equal((await view(joinedAdmin, "sh-cue")).serves, true);
    assert.equal((await view(homeOwner, "sh-cue")).serves, true);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: ["w1", "w2"] }))[0], 200);
    assert.notEqual(profile("wh").enabled, false);
    assert.deepEqual(profile("wh").withheld, ["w1", "w2"]);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { withheld: ["w1", "w2", "w3"] }))[0], 200);
    assert.equal(profile("wh").enabled, false, "the last workspace withheld is the profile turned off");
    assert.equal(profile("wh").withheld, undefined);
    assert.equal((await view(homeOwner, "wh")).withheld, undefined);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { enabled: true, withheld: ["w2", "w3"] }))[0], 200);
    assert.notEqual(profile("wh").enabled, false);
    assert.deepEqual(profile("wh").withheld, ["w2", "w3"]);
    assert.equal((await view(homeOwner, "wh")).serves, true);
    assert.equal((await view(joinedAdmin, "wh")).serves, false);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { enabled: false }))[0], 200);
    assert.equal(profile("wh").enabled, false);
    assert.equal(profile("wh").withheld, undefined, "turned off clears withheld");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wh", { enabled: true, withheld: [] }))[0], 200);
    assert.notEqual(profile("wh").enabled, false);
    assert.equal(profile("wh").withheld, undefined);
    assert.equal((await view(homeOwner, "wh")).serves, true);
    assert.equal((await view(joinedAdmin, "wh")).serves, true);

    // An Antigravity CLI subscription's directQuota and agyFastReset, and a Claude Code profile's backgroundOnMessage and
    // claudeArtifacts, as the two Antigravity cases and the machine-login case switch them (on a profile config.json
    // has, not one PUT makes): only the default's opposite written, kept through other edits, anything but a boolean
    // refused where Node refuses it.
    assert.equal((await view(homeOwner, "cx")).directQuota, undefined, "no other profile says it");
    for (const flag of ["directQuota", "agyFastReset"]) {
      assert.equal(profile("ag")[flag], undefined);
      assert.equal((await view(homeOwner, "ag"))[flag], false);
      assert.equal((await ask(homeOwner, "PUT", "/profiles/ag", { [flag]: true }))[0], 200);
      assert.equal(profile("ag")[flag], true);
      assert.equal((await ask(homeOwner, "PUT", "/profiles/ag", { name: "Antigravity" }))[0], 200);
      assert.equal((await view(homeOwner, "ag"))[flag], true, "survives other edits");
      assert.equal((await ask(homeOwner, "PUT", "/profiles/ag", { [flag]: false }))[0], 200);
      assert.equal(profile("ag")[flag], undefined, "only the default's opposite is written");
      assert.equal((await view(homeOwner, "ag"))[flag], false);
      assert.deepEqual(said(await ask(homeOwner, "PUT", "/profiles/ag", { [flag]: "no" })), [400, { error: `${flag} must be a boolean` }]);
    }
    assert.equal((await view(homeOwner, "wc")).backgroundOnMessage, true);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { backgroundOnMessage: false }))[0], 200);
    assert.equal(profile("wc").backgroundOnMessage, false);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { name: "Claude W" }))[0], 200);
    assert.equal((await view(homeOwner, "wc")).backgroundOnMessage, false);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { backgroundOnMessage: true }))[0], 200);
    assert.equal("backgroundOnMessage" in profile("wc"), false);
    assert.equal((await view(homeOwner, "wc")).claudeArtifacts, true);
    assert.deepEqual(said(await ask(homeOwner, "PUT", "/profiles/wc", { claudeArtifacts: "no" })), [400, { error: "claudeArtifacts must be a boolean" }]);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { claudeArtifacts: false }))[0], 200);
    assert.equal(profile("wc").claudeArtifacts, false);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { name: "Claude" }))[0], 200);
    assert.equal((await view(homeOwner, "wc")).claudeArtifacts, false);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/wc", { claudeArtifacts: true }))[0], 200);
    assert.equal("claudeArtifacts" in profile("wc"), false);
    assert.equal((await view(homeOwner, "wc")).claudeArtifacts, true);

    // "editing a profile's access keeps a blank key but never carries it to another kind" (all but the key given to
    // Codex as OPENCODE_GO_KEY, which no session here runs to show)
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { access: { kind: "opencode-go", key: "ocg-key-123456" } }))[0], 200);
    assert.equal(profile("cx").access.key, "ocg-key-123456");
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { name: "Codex OCG", access: { kind: "opencode-go", key: "" } }))[0], 200);
    assert.deepEqual([profile("cx").access.key, profile("cx").name], ["ocg-key-123456", "Codex OCG"]);
    assert.equal((await ask(homeOwner, "PUT", "/profiles/cx", { access: { kind: "subscription", key: "" } }))[0], 200);
    assert.equal(profile("cx").access.key, undefined);
    assert.equal((await view(homeOwner, "cx")).loginCommand, `CODEX_HOME=${join(a.data, "homes/cx")} codex login`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    providerServer.closeAllConnections();
    await new Promise<void>((r) => providerServer.close(() => r()));
  }
});
test("blackbox HTTP: profile switches, deletes, host-disabled copies, enabled across workspaces, archiving, auto-chats and runtimes as accounts-routes says", { skip, timeout: 60000 }, async () => { await case2; });

// ---- A station of a case's own, reached as its members are, and stand-ins for what it asks outside ----

/// A stand-in for a provider: each request kept (method, url, headers, body) and answered by `answer`, which may wait.
async function upstream(answer: (req: { method: string; url: string; headers: Record<string, string>; body: string }) => Promise<[number, unknown]> | [number, unknown]) {
  const asked: { method: string; url: string; headers: Record<string, string>; body: string }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const one = { method: String(req.method), url: String(req.url), headers: req.headers as Record<string, string>, body: Buffer.concat(chunks).toString("utf8") };
      asked.push(one);
      const [status, body] = await answer(one);
      res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    asked,
    count: (match: (u: string) => boolean) => asked.filter((a) => match(a.url)).length,
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}

/// A gate a stand-in waits at until opened.
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

const EVERY_RUNTIME = { "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot,kiro", "stillfail-profile-services": "1" };

type Ask = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<[number, any]>;

/// A station of its own: home workspace w1, joined `joined`, its config.json `config`, `env` beside its harness's; its
/// members by workspace and role (`as`), `restart` starting it again on the same data.
async function station(config: object, o: { joined?: string[]; env?: Record<string, string>; path?: string; lang?: string } = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir(config);
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: (o.joined ?? []).map((w) => ({ workspace: w, workspace_name: w, name: "a", peers, revocations: [] })),
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const env = { PATH: o.path ?? binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:1", STILLFAIL_CHATGPT_API: "http://127.0.0.1:1", ...o.env };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  let run!: Launched;
  let at = "";
  let eps: { close(): Promise<void> }[] = [];
  const conns = new Map<string, any>();
  const start = async () => {
    run = await launch(a.data, a.app, env);
    const port = await given("mesh listening", () => run.meshPort(), run.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, run.err);
    at = `127.0.0.1:${port}`;
    conns.clear();
  };
  await start();
  const as = (ws: string, role: string, email = `${role}-${ws}@example.com`): Ask => {
    const key = `${ws}/${role}/${email}`;
    return async (method, path, body, headers = {}) => {
      let c = conns.get(key);
      if (c === undefined) {
        const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
        eps.push(ep);
        c = await openAdminConn(ep, a.id, at, signMemberJwt(ws, ep.id(), role, { sub: `u-${key}`, email }));
        assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
        conns.set(key, c);
      }
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json", "stillfail-lang": o.lang ?? "zh", ...EVERY_RUNTIME, ...headers,
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = text;
      try { json = JSON.parse(text); } catch {}
      return [r.status, json];
    };
  };
  const owner = as("w1", "owner", "owner@example.com");
  const configText = () => readFileSync(join(a.data, "config.json"), "utf8");
  const profile = (id: string) => JSON.parse(configText()).profiles.find((x: any) => x.id === id);
  const view = async (id: string, by: Ask = owner) => {
    const [status, ov] = await by("GET", "/overview");
    assert.equal(status, 200, JSON.stringify(ov));
    return (ov.profiles ?? []).find((x: any) => x.id === id);
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await run.stop();
  };
  return {
    data: a.data, out, run: () => run, as, owner, profile, view, configText,
    raw: () => JSON.parse(configText()),
    // (`between`: what is done to its files while it is stopped)
    restart: async (between?: () => void) => { await close(); between?.(); await start(); },
    close,
  };
}

/// What a refusal says, past any code a newer core reads beside its words.
const said = (r: [number, any]): [number, { error: unknown }] => [r[0], { error: r[1]?.error }];

/// A PATH whose fake Claude Code first says the environment it was started with (`env-<pid>` in `out`).
function claudeSayingEnv(): string {
  const path = binOf("a-reply");
  renameSync(join(path, "claude"), join(path, "claude-real"));
  writeFileSync(join(path, "claude"), `#!/bin/sh\nprintf '%s\\n' "$*" > "$FAKE_OUT/args-$$"\n/usr/bin/env > "$FAKE_OUT/env-$$"\nexec "$(dirname "$0")/claude-real" "$@"\n`);
  chmodSync(join(path, "claude"), 0o755);
  return path;
}

/// Whether the Claude Code process that wrote `env-<pid>` was started as a text-only helper (a title's, a choice's).
const helperRun = (out: string, envFile: string) => {
  const args = join(out, envFile.replace(/^env-/, "args-"));
  return existsSync(args) && readFileSync(args, "utf8").includes("--no-session-persistence");
};

/// The environment Claude Code is started with for a chat on `profile` (`key`: the chat's, given back).
async function claudeEnvOf(s: Awaited<ReturnType<typeof station>>, profile: string, key?: { key: string; thread: number }): Promise<Record<string, string>> {
  const known = new Set(readdirSync(s.out).filter((f) => f.startsWith("env-")));
  const [st, made] = await s.owner("POST", "/sessions", { runtime: "claude", profile, title: `env ${profile}` });
  assert.equal(st, 200, JSON.stringify(made));
  if (key) { key.key = made.key; key.thread = made.thread.id; }
  assert.ok((await s.owner("POST", `/threads/${made.thread.id}/messages`, { text: "hi" }))[0] < 300);
  const file = await given(`claude started on ${profile}`, () => readdirSync(s.out).find((f) => f.startsWith("env-") && !known.has(f) && !helperRun(s.out, f)), s.run().err);
  const text = await given(`claude's environment on ${profile}`, () => { const t = readFileSync(join(s.out, file), "utf8"); return t.includes("PATH=") ? t : null; }, s.run().err);
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) { const i = line.indexOf("="); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1); }
  return env;
}

const case3 = lane(async () => {
  let models: string[] = ["claude-opus-5-5", "claude-sonnet-5-5"];
  let modelsStatus = 200;
  let hold: ReturnType<typeof gate> | null = null;
  const anthropic = await upstream(async (req) => {
    if (!req.url.startsWith("/v1/models")) return [404, {}];
    if (hold) await hold.opened;
    return modelsStatus === 200 ? [200, { data: models.map((id) => ({ id })) }] : [modelsStatus, { error: "unavailable" }];
  });
  const listed = () => anthropic.count((u) => u.startsWith("/v1/models"));
  const s = await station({
    language: "zh",
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value", ANTHROPIC_BASE_URL: "https://example" } },
      { id: "cx", runtime: "codex", home: "homes/cx" },
      { id: "ak", runtime: "claude", home: "homes/ak", access: { kind: "anthropic-api", key: "sk-ant-ak" } },
      { id: "p1", runtime: "claude", home: "homes/p1", access: { kind: "anthropic-api", key: "sk-ant-p1" } },
      { id: "p2", runtime: "claude", home: "homes/p2", access: { kind: "anthropic-api", key: "sk-ant-p2" } },
      { id: "rt", runtime: "claude", home: "homes/rt", access: { kind: "anthropic-api", key: "sk-ant-rt" }, env: { SESSION_ROUTE: "{route}" } },
    ],
    agentEnv: { STILLFAIL_TEST_AGENT_VAR: "on" },
  }, { env: { STILLFAIL_ANTHROPIC_API: anthropic.base }, path: claudeSayingEnv() });
  try {
    const { owner, view, profile } = s;
    const checked = (id: string) => given(`${id} checked`, async () => (await view(id))?.check?.state ? true : null, s.run().err);

    // "an API key can be disabled and re-enabled without losing the key or its settings"
    assert.equal((await owner("PUT", "/profiles/key", { runtime: "claude", access: { kind: "anthropic-api", key: "sk-my-secret" }, models: ["opus"] }))[0], 200);
    await checked("key");
    assert.equal((await view("key")).enabled, true);
    assert.equal((await owner("PUT", "/profiles/key", { enabled: "no" }))[0], 400);
    assert.equal((await owner("PUT", "/profiles/key", { enabled: false }))[0], 200);
    assert.equal((await view("key")).enabled, false);
    assert.equal(profile("key").access.key, "sk-my-secret");
    assert.deepEqual(profile("key").models, ["opus"]);
    const beforeOff = listed();
    assert.equal((await owner("POST", "/profiles/key/check"))[0], 409);
    assert.equal(listed(), beforeOff, "a disabled key is not checked by hand");
    assert.equal((await owner("PUT", "/profiles/key", { name: "Backup" }))[0], 200);
    assert.equal(profile("key").enabled, false, "other edits retain the disabled state");
    assert.equal(listed(), beforeOff, "nor checked in the background");
    assert.equal((await owner("PUT", "/profiles/key", { enabled: true }))[0], 200);
    assert.equal((await view("key")).enabled, true);
    assert.equal(profile("key").access.key, "sk-my-secret");
    assert.deepEqual(profile("key").models, ["opus"]);

    // "profile env: strings set, null removes, omitted keys stay"
    assert.equal((await owner("PUT", "/profiles/cc", { env: { ANTHROPIC_BASE_URL: null, EXTRA: "1" } }))[0], 200);
    assert.deepEqual(profile("cc").env, { ANTHROPIC_API_KEY: "sk-very-secret-value", EXTRA: "1" });
    const given_ = await claudeEnvOf(s, "cc");
    assert.deepEqual([given_.ANTHROPIC_API_KEY, given_.EXTRA, given_.ANTHROPIC_BASE_URL], ["sk-very-secret-value", "1", undefined]);
    assert.equal((await owner("PUT", "/profiles/cc", { env: { "BAD NAME": "x" } }))[0], 400);
    assert.equal((await owner("PUT", "/profiles/new-one", { runtime: "codex" }))[0], 200);
    assert.equal((await view("new-one")).home, join(s.data, "homes/new-one"));
    assert.deepEqual((await view("cc")).env, [
      { key: "ANTHROPIC_API_KEY", secret: true, value: "sk-ve…alue" },
      { key: "EXTRA", secret: false, value: "1" },
    ], "secrets are masked for the pages");

    // "devices asking a profile's check at once share one probe; one asked after it ends probes again"
    // Whether all 20 reach the station before its first probe is read is not this suite's to hold, so the binary
    // shows what holds either way: one answer for all, probed at least once. That asks joining a check under way share
    // it is host_sessions' `accounts_routes_parity_test.pion` "parity(accounts-routes): devices asking a profile's check
    // while one is under way share it; one asked after it is answered checks again".
    assert.equal((await owner("POST", "/profiles/ak/check"))[0], 200);
    hold = gate();
    const before = listed();
    const asked = Array.from({ length: 20 }, () => owner("POST", "/profiles/ak/check"));
    await given("the probe started", () => listed() > before, s.run().err);
    const opened = hold;
    hold = null;
    opened.open();
    const answers = await Promise.all(asked);
    assert.deepEqual(new Set(answers.map((x) => x[0])), new Set([200]));
    const unstamped = (body: unknown) => JSON.stringify(body, (k, v) => (k === "checkedAt" ? undefined : v));
    assert.equal(new Set(answers.map((x) => unstamped(x[1]))).size, 1, `20 devices asking at once are told one check: ${unstamped(answers[0]![1])}`);
    assert.ok(listed() - before >= 1, "20 devices asking at once probe the provider");
    const after = listed();
    assert.equal((await owner("POST", "/profiles/ak/check"))[0], 200);
    assert.equal(listed() - after, 1, "asked again after it ended, it is probed again");
    // A station's own checks (after an edit, a sign-in, a refusal) never take the answer of one a device asked.
    hold = gate();
    const device = owner("POST", "/profiles/ak/check");
    await given("the device's probe started", () => listed() - after === 2, s.run().err);
    assert.equal((await owner("PUT", "/profiles/ak", { name: "Key" }))[0], 200);
    await given("the station's own probe started apart", () => listed() - after === 3, s.run().err);
    const own = hold;
    hold = null;
    own.open();
    assert.equal((await device)[0], 200);

    // "a check that cannot read the models this time keeps those it read last"
    await owner("POST", "/profiles/ak/check");
    assert.deepEqual((await view("ak")).models, ["claude-opus-5-5", "claude-sonnet-5-5"]);
    modelsStatus = 503;
    assert.equal((await owner("POST", "/profiles/ak/check"))[0], 200);
    assert.equal((await view("ak")).check.state, "failed");
    assert.deepEqual((await view("ak")).models, ["claude-opus-5-5", "claude-sonnet-5-5"], "a check failing a moment: still the models it runs");
    modelsStatus = 200;
    models = ["claude-opus-5-5"];
    await owner("POST", "/profiles/ak/check");
    assert.deepEqual((await view("ak")).models, ["claude-opus-5-5"], "a list read again replaces it");
    // (and "a check that finds ... others makes it again": a model found runs on it)
    models = ["claude-opus-5-5", "claude-haiku-5"];
    await owner("POST", "/profiles/ak/check");
    assert.ok((await view("ak")).models.includes("claude-haiku-5"), "the model found runs on it");

    // "PUT /profiles/:id disabledModels toggles per-profile models without re-checking provider or affecting sibling profiles"
    models = ["claude-opus-5-5", "claude-sonnet-5"];
    await owner("POST", "/profiles/p1/check");
    await owner("POST", "/profiles/p2/check");
    const c0 = listed();
    assert.equal((await owner("PUT", "/profiles/p1", { disabledModels: [123] }))[0], 400);
    assert.equal((await owner("PUT", "/profiles/p1", { disabledModels: ["claude-sonnet-5"] }))[0], 200);
    // (a check asked by hand after it ends after any it set off: only its own reached the provider)
    assert.equal((await owner("POST", "/profiles/ak/check"))[0], 200);
    assert.equal(listed(), c0 + 1, "updating only disabledModels skips external provider check");
    assert.deepEqual((await view("p1")).models, ["claude-opus-5-5"]);
    assert.deepEqual((await view("p1")).disabledModels, ["claude-sonnet-5"]);
    assert.deepEqual((await view("p2")).models, ["claude-opus-5-5", "claude-sonnet-5"]);
    assert.equal((await view("p2")).disabledModels, undefined);
    assert.equal((await owner("PUT", "/profiles/p1", { addModel: "claude-sonnet-5" }))[0], 200);
    assert.deepEqual((await view("p1")).models, ["claude-sonnet-5", "claude-opus-5-5"], "adding a previously disabled model re-enables it");
    assert.equal((await view("p1")).disabledModels, undefined);

    // "an Antigravity CLI subscription asks Google's API for its quota only when turned on; no other profile says it"
    // "an Antigravity CLI subscription enables agyFastReset only when turned on; no other profile says it"
    assert.equal((await owner("PUT", "/profiles/ag", { runtime: "agy", access: { kind: "subscription" } }))[0], 200);
    for (const flag of ["directQuota", "agyFastReset"]) {
      assert.equal((await view("cx"))[flag], undefined);
      assert.equal(profile("ag")[flag], undefined);
      assert.equal((await view("ag"))[flag], false);
      assert.equal((await owner("PUT", "/profiles/ag", { [flag]: true }))[0], 200);
      assert.equal(profile("ag")[flag], true);
      await owner("PUT", "/profiles/ag", { name: "Antigravity" });
      assert.equal((await view("ag"))[flag], true, "survives other edits");
      await owner("PUT", "/profiles/ag", { [flag]: false });
      assert.equal(profile("ag")[flag], undefined, "only the default's opposite is written");
      assert.equal((await view("ag"))[flag], false);
      assert.deepEqual(said(await owner("PUT", "/profiles/ag", { [flag]: "no" })), [400, { error: `${flag} must be a boolean` }]);
    }
    // A machine-login agy subscription profile also allows toggling agyFastReset.
    // (one config.json names, written while the station is stopped)
    await s.restart(() => {
      const raw = s.raw();
      raw.profiles.push({ id: "ag-m", runtime: "agy", home: "homes/ag-m", machine: true, access: { kind: "subscription" } });
      writeFileSync(join(s.data, "config.json"), JSON.stringify(raw));
    });
    assert.equal((await view("ag-m")).agyFastReset, false);
    assert.equal((await owner("PUT", "/profiles/ag-m", { agyFastReset: true }))[0], 200);
    assert.equal(profile("ag-m").agyFastReset, true);
    assert.equal((await view("ag-m")).agyFastReset, true);
    await owner("PUT", "/profiles/ag-m", { agyFastReset: false });
    assert.equal(profile("ag-m").agyFastReset, undefined);
    assert.equal((await view("ag-m")).agyFastReset, false);

    // What a chat's agent is opened with (actor.ts `openOptions`, claude.ts): its runtime's temporary files in its own
    // room beside its workspace, its requests kept together by its key, the owners' variables, and IS_SANDBOX only as root.
    const chat = { key: "", thread: 0 };
    const openedEnv = await claudeEnvOf(s, "rt", chat);
    const tmp = openedEnv.CLAUDE_CODE_TMPDIR ?? "";
    assert.ok(tmp.startsWith(join(s.data, "sessions")) && tmp.endsWith("/tmp") && existsSync(tmp) && existsSync(join(tmp, "..", "workspace")), `its own tmp/: ${tmp}`);
    assert.equal(openedEnv.SESSION_ROUTE, chat.key, "its requests kept together by its key");
    assert.equal(openedEnv.STILLFAIL_TEST_AGENT_VAR, "on");
    assert.equal(openedEnv.IS_SANDBOX, process.getuid?.() === 0 ? "1" : undefined);
    // A text-only helper's (its title's, on the account a check found signed in) gets the owners' variables too
    // (runtime.ts `cleanEnv`).
    assert.equal((await owner("POST", "/profiles/rt/check"))[0], 200);
    const helpers = new Set(readdirSync(s.out).filter((f) => f.startsWith("env-")));
    await owner("POST", `/threads/${chat.thread}/regenerate-title`, {});
    const helperFile = await given("a helper started", () => readdirSync(s.out).find((f) => f.startsWith("env-") && !helpers.has(f) && helperRun(s.out, f)), s.run().err);
    const helperEnv = await given("the helper's environment", () => { const t = readFileSync(join(s.out, helperFile), "utf8"); return t.includes("PATH=") ? t : null; }, s.run().err);
    assert.ok(helperEnv.split("\n").includes("STILLFAIL_TEST_AGENT_VAR=on"), "the helper's environment has the owners' variables");
  } finally {
    await s.close();
    await anthropic.close();
  }
});
test("blackbox HTTP: API keys against a stand-in Anthropic: one PUT makes turned off and on, profile env, a check devices share, model lists kept, disabledModels, the Antigravity switches", { skip, timeout: 120000 }, async () => { await case3; });

/// Stand-in login commands (accounts-fakes.ts `fakeLogin`, the Node rig's): Claude's prints a link and reads a code
/// (`good-code#y` or its page's address signs in, one with no `#` it would not take, any other fails); Codex's prints a
/// device link and code and signs in once `$FAKE_OUT/approve` is there (taken), writing its home's auth.json. Each
/// `claude auth login` is kept in `$FAKE_OUT/args.log`, each `claude auth status` in `$FAKE_OUT/claude-status.log`. `codex login status` says signed out where its home has
/// `signed-out`; its app-server refuses a renewal (`account/read`); `claude --version` says 2.1.321.
function signInCommands(): string {
  const path = binOf("a-reply");
  renameSync(join(path, "claude"), join(path, "claude-real"));
  const script = `#!/bin/sh
case "$(basename "$0")" in
claude)
  if [ "$1" = "--version" ]; then [ -e "$FAKE_OUT/no-claude" ] && exit 127; echo "2.1.321 (Claude Code)"; exit 0; fi
  if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
    echo "$(/bin/date +%s%3N) [$*] ppid=$PPID $CLAUDE_CONFIG_DIR" >> "$FAKE_OUT/claude-status.log"
    if [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; fi
    echo '{"loggedIn":false}'; exit 1
  fi
  if [ "$1" = "auth" ]; then
    echo "$*" >> "$FAKE_OUT/args.log"
    echo "Opening browser to sign in…"
    echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y"
    printf "Paste code here if prompted > "
    while read code; do
      case "$code" in *"code=good-code&state=y"*) code="good-code#y" ;; esac
      left="\${code%%#*}"; right="\${code#*#}"
      if [ "$left" = "$code" ] || [ -z "$left" ] || [ -z "$right" ]; then echo "Invalid code. Please make sure the full code was copied"; continue; fi
      if [ "$code" = "good-code#y" ]; then
        /bin/mkdir -p "$CLAUDE_CONFIG_DIR"
        printf '{"claudeAiOauth":{"accessToken":"fake-access","refreshToken":"r","expiresAt":%s}}' "4102444800000" > "$CLAUDE_CONFIG_DIR/.credentials.json"
        echo "Login successful"; exit 0
      fi
      echo "OAuth error: invalid code"; exit 1
    done
    exit 1
  fi
  exec "$(dirname "$0")/claude-real" "$@" ;;
codex)
  if [ "$1" = "login" ] && [ "$2" = "status" ]; then
    echo "$(/bin/date +%s%3N) [$*] ppid=$PPID $CODEX_HOME" >> "$FAKE_OUT/codex-status.log"
    if [ -f "$CODEX_HOME/signed-out" ] || [ ! -f "$CODEX_HOME/auth.json" ]; then echo "out $CODEX_HOME" >> "$FAKE_OUT/codex-said.log"; echo "Not logged in"; exit 1; fi
    echo "in $CODEX_HOME" >> "$FAKE_OUT/codex-said.log"
    echo "Logged in using ChatGPT"; exit 0
  fi
  if [ "$1" = "login" ]; then
    printf "1. Open this link\\n   \\033[94mhttps://auth.openai.com/codex/device\\033[0m\\n2. Enter this one-time code\\n   \\033[94mABCD-12345\\033[0m\\n"
    while [ ! -e "$FAKE_OUT/approve" ] && [ ! -e "$FAKE_OUT/approve-all" ]; do sleep 0.05; done
    /bin/rm -f "$FAKE_OUT/approve"
    /bin/mkdir -p "$CODEX_HOME"
    printf '{"tokens":{"access_token":"fake-access","account_id":"acct"}}' > "$CODEX_HOME/auth.json"
    echo "Successfully logged in"; exit 0
  fi
  if [ "$1" = "app-server" ]; then
    # (its login holds no refresh token: a renewal asked of it is refused, as the provider refuses one)
    while IFS= read -r line; do
      id=\${line#*'"id":'}; id=\${id%%,*}
      case "$line" in
        *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\n' "$id" ;;
        *'"method":"model/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null}}\n' "$id" ;;
        *'"method":"account/read"'*) printf '{"id":%s,"error":{"code":-32603,"message":"failed to refresh token: 401 Unauthorized"}}\n' "$id" ;;
      esac
    done
    exit 0
  fi
  exit 1 ;;
esac
`;
  for (const cmd of ["claude", "codex"]) { writeFileSync(join(path, cmd), script); chmodSync(join(path, cmd), 0o755); }
  return path;
}

const case4 = lane(async () => {
  const s = await station({
    language: "zh",
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value" } },
      { id: "cxo", runtime: "codex", home: "homes/cxo", access: { kind: "subscription" } },
    ],
  }, { path: signInCommands(), env: { HOME: fresh("home") } });
  try {
    const { owner, view } = s;
    const approve = () => writeFileSync(join(s.out, "approve"), "yes");
    const job = async (id: string) => (await owner("GET", `/profiles/${id}/login`))[1]?.job;
    const wait = (id: string, state: string) => given(`${id} ${state}`, async () => { const j = await job(id); return j?.state === state ? j : null; }, async () => JSON.stringify([await job(id), (await view(id))?.check, existsSync(join(s.out, "codex-said.log")) ? readFileSync(join(s.out, "codex-said.log"), "utf8") : null]));

    // "a subscription sign-in runs on the station's machine and relays the link, the code and the result"
    assert.equal((await owner("PUT", "/profiles/sub", { runtime: "claude", access: { kind: "subscription" } }))[0], 200);
    assert.equal((await owner("POST", "/profiles/cc/login"))[0], 400, "keyed profiles do not sign in");
    assert.deepEqual(said(await owner("GET", "/profiles/nope/login")), [404, { error: "unknown profile nope" }]);
    await owner("POST", "/profiles/sub/login");
    const needs = await wait("sub", "needs_code");
    assert.ok(needs.url.startsWith("https://claude.com/cai/oauth/authorize?"));
    assert.deepEqual(said(await owner("POST", "/profiles/sub/login-code", { code: "good-code" })), [400, { error: "授权码不完整，请复制授权页面上的完整授权码（含 # 及后面的部分）" }]);
    assert.equal((await owner("POST", "/profiles/sub/login-code", { code: "good-code#other" }))[0], 400);
    assert.equal((await view("sub")).login?.state, "needs_code", JSON.stringify(await view("sub")));
    await owner("POST", "/profiles/sub/login-code", { code: "wrong#y" });
    assert.ok((await wait("sub", "failed")).error.includes("invalid code"));
    assert.equal((await owner("POST", "/profiles/sub/login-code", { code: "again" }))[0], 400);
    await owner("POST", "/profiles/sub/login");
    await wait("sub", "needs_code");
    await owner("POST", "/profiles/sub/login-code", { code: " good-code#y " });
    await wait("sub", "done");
    assert.equal((await owner("PUT", "/profiles/cxs", { runtime: "codex", access: { kind: "subscription" } }))[0], 200);
    await owner("POST", "/profiles/cxs/login");
    const device = await wait("cxs", "needs_approval");
    assert.deepEqual([device.url, device.userCode], ["https://auth.openai.com/codex/device", "ABCD-12345"]);
    approve();
    await wait("cxs", "done");
    assert.equal((await view("cxs")).login.state, "done");
    // Cancelled from the page.
    await owner("POST", "/profiles/sub/login");
    await wait("sub", "needs_code");
    assert.equal((await owner("DELETE", "/profiles/sub/login"))[1].job.state, "cancelled");
    // Cancelling an already-finished sign-in drops the stale job record (FB-64).
    assert.equal((await owner("DELETE", "/profiles/cxs/login"))[1].job, null);
    assert.equal((await view("cxs")).login, null);

    // "a sign-in whose post-sign-in check still says login clears the stale done job (FB-64)"
    mkdirSync(join(s.data, "homes/cxo"), { recursive: true });
    writeFileSync(join(s.data, "homes/cxo/signed-out"), "1");
    await owner("POST", "/profiles/cxo/login");
    await wait("cxo", "needs_approval");
    approve();
    await given("stale done job cleared after the check still says login", async () => (await view("cxo"))?.login === null && (await view("cxo")).check?.state === "login", async () => JSON.stringify(await view("cxo")));
    assert.equal((await job("cxo")), null);

    // "a sign-in after its profile was deleted makes a profile beside the home left behind"
    writeFileSync(join(s.out, "approve-all"), "yes");
    const signedIn = async () => {
      const [status, body] = await owner("POST", "/logins", { runtime: "codex" });
      assert.equal(status, 200, JSON.stringify(body));
      return given(`the sign-in ${body.id} made a profile`, async () => {
        const [, ov] = await owner("GET", "/overview");
        const login = (ov.logins ?? []).find((l: any) => l.id === body.id);
        assert.equal(login?.error ?? null, null, JSON.stringify(login));
        return login?.created as string | undefined;
      }, s.run().err);
    };
    const first = await signedIn();
    assert.equal(s.profile(first).name, "ChatGPT 订阅");
    assert.equal((await owner("DELETE", `/profiles/${first}`))[0], 200);
    assert.ok(existsSync(join(s.data, "homes", first)), "a deleted profile's home stays");
    const second = await signedIn();
    assert.notEqual(second, first);
    assert.ok(s.profile(second));
    const [, made] = await owner("POST", "/logins", { runtime: "claude" });
    assert.deepEqual(await owner("DELETE", `/logins/${made.id}`), [200, { ok: true }]);
    assert.equal((await owner("DELETE", `/logins/${made.id}`))[0], 404);
    assert.deepEqual(said(await owner("POST", "/logins", { runtime: "nope" })), [400, { error: "unknown runtime nope" }]);

    // "Claude sign-ins prefill --email when known and bind their browser state file across profile creation and
    // cancellation" (the command's words and the sign-in's own home; the page in the station's browser is not asked)
    await owner("PUT", "/profiles/sub1", { name: "Claude 1", runtime: "claude", access: { kind: "subscription" } });
    mkdirSync(join(s.data, "homes/sub1"), { recursive: true });
    writeFileSync(join(s.data, "homes/sub1/.claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "cuesurf1@proton.me" } }));
    await owner("POST", "/profiles/sub1/login");
    await wait("sub1", "needs_code");
    await owner("DELETE", "/profiles/sub1/login");
    await owner("PUT", "/profiles/sub2", { name: "cuesurf2@proton.me", runtime: "claude", access: { kind: "subscription" } });
    await owner("POST", "/profiles/sub2/login");
    await wait("sub2", "needs_code");
    await owner("DELETE", "/profiles/sub2/login");
    await owner("PUT", "/profiles/sub3", { name: "Claude 主账号", runtime: "claude", access: { kind: "subscription" } });
    await owner("POST", "/profiles/sub3/login");
    await wait("sub3", "needs_code");
    await owner("DELETE", "/profiles/sub3/login");
    const lines = readFileSync(join(s.out, "args.log"), "utf8").trim().split("\n");
    assert.deepEqual(lines.slice(-3), [
      "auth login --claudeai --email cuesurf1@proton.me",
      "auth login --claudeai --email cuesurf2@proton.me",
      "auth login --claudeai",
    ]);
    const loginOf = async (id: string) => ((await owner("GET", "/overview"))[1].logins ?? []).find((l: any) => l.id === id);
    const [, started] = await owner("POST", "/logins", { runtime: "claude" });
    await given("the new sign-in needs its code", async () => (await loginOf(started.id))?.job?.state === "needs_code", s.run().err);
    assert.equal((await owner("POST", `/logins/${started.id}/code`, { code: "good-code" }))[0], 400);
    assert.equal((await loginOf(started.id)).job.state, "needs_code");
    await owner("POST", `/logins/${started.id}/code`, { code: "https://platform.claude.com/oauth/code/callback?code=good-code&state=y" });
    const created = await given("the new sign-in made a profile", async () => (await loginOf(started.id))?.created, s.run().err);
    assert.ok(s.profile(created));
    const [, dropped] = await owner("POST", "/logins", { runtime: "claude" });
    await given("the dropped sign-in needs its code", async () => (await loginOf(dropped.id))?.job?.state === "needs_code", s.run().err);
    await owner("DELETE", `/logins/${dropped.id}`);
    // (removed on the pool after the answer, by its name: what the answer itself proves of it is the Node case's partial)
    await given("a dropped sign-in's home goes with it", () => !existsSync(join(s.data, "homes", dropped.id)), s.run().err);
  } finally {
    await s.close();
  }
});
test("blackbox HTTP: subscription sign-ins on the station's machine: link, code and result relayed, a stale done job cleared, a profile made beside a home left behind, Claude's --email", { skip, timeout: 120000 }, async () => { await case4; });

const case5 = lane(async () => {
  let usage: [number, unknown] = [200, { rate_limit: { primary_window: { used_percent: 12 } } }];
  const chatgpt = await upstream((req) => (req.url.startsWith("/backend-api/wham/usage") ? usage : [404, {}]));
  let extra: boolean | undefined;
  let grantLeft = 1;
  // (Anthropic refusing `cc-over`'s token alone, once its login is over: `cc` and `cf` are read as before)
  let claudeOver = false;
  const anthropic = await upstream((req) => {
    const over = claudeOver && req.headers.authorization === "Bearer claude-over-token";
    if (over && (req.url.startsWith("/api/oauth/usage") || req.url.startsWith("/v1/models"))) return [401, { error: { type: "authentication_error" } }];
    if (req.url.startsWith("/api/oauth/usage")) {
      return [200, {
        seven_day: { utilization: grantLeft > 0 ? 100 : 3, resets_at: null },
        ...(extra === undefined ? {} : { extra_usage: { is_enabled: extra } }),
        juniper_tide: { eligible: false, ineligible_reason: "not_at_wall", arm: null, available: false },
        cedar_ember: { eligible: true, grants: [{ id: "launch-fable", resets_total: 1, resets_left: grantLeft, ends_at: "2027-03-09T07:59:00+00:00", paused: false, usable_now: true }], next_grant_id: grantLeft > 0 ? "launch-fable" : null },
      }];
    }
    if (req.url === "/api/oauth/profile") return [200, { organization: { uuid: "0f0e-org" } }];
    if (req.url === "/api/organizations/0f0e-org/reset_rate_limits") {
      const result = grantLeft > 0 ? "reset" : "already_used";
      grantLeft = 0;
      return [200, { result, resets_left: 0 }];
    }
    if (req.url.startsWith("/v1/models")) return [200, { data: [{ id: "claude-opus-5-5" }] }];
    return [404, {}];
  });
  const codexAuth = JSON.stringify({ tokens: { access_token: "fake-access", account_id: "acct" } });
  const claudeCredentials = JSON.stringify({ claudeAiOauth: { accessToken: "claude-token", refreshToken: "r", expiresAt: 4102444800000 } });
  // (no refresh token: a refused token is not renewed, so its login is over)
  const claudeOverCredentials = JSON.stringify({ claudeAiOauth: { accessToken: "claude-over-token", refreshToken: "", expiresAt: 4102444800000 } });
  const s = await station({
    language: "zh",
    profiles: [
      { id: "cx", runtime: "codex", home: "homes/cx", access: { kind: "subscription" } },
      { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
      { id: "cf", runtime: "claude", home: "homes/cf", access: { kind: "subscription" } },
      { id: "cc-over", runtime: "claude", home: "homes/cc-over", access: { kind: "subscription" } },
    ],
  }, { path: signInCommands(), env: { HOME: fresh("home"), STILLFAIL_CHATGPT_API: chatgpt.base, STILLFAIL_ANTHROPIC_API: anthropic.base } });
  for (const [home, file, text] of [["cx", "auth.json", codexAuth], ["linked", "auth.json", codexAuth], ["cc", ".credentials.json", claudeCredentials], ["cf", ".credentials.json", claudeCredentials], ["cc-over", ".credentials.json", claudeOverCredentials]]) {
    mkdirSync(join(s.data, "homes", home!), { recursive: true });
    writeFileSync(join(s.data, "homes", home!, file!), text!);
  }
  try {
    const { owner, view } = s;
    const checks = () => (existsSync(join(s.out, "codex-status.log")) ? readFileSync(join(s.out, "codex-status.log"), "utf8").split("\n").filter((l) => l.endsWith("/homes/cx")).length : 0);
    const claudeChecks = () => (existsSync(join(s.out, "claude-status.log")) ? readFileSync(join(s.out, "claude-status.log"), "utf8").split("\n").filter((l) => l.endsWith("/homes/cc-over")).length : 0);
    const usageAsked = () => chatgpt.count((u) => u.startsWith("/backend-api/wham/usage"));
    // (what a count that fails says: each status command run, when and as what, the station's last words, the allowance
    // reads asked)
    const said = async () => [
      existsSync(join(s.out, "codex-status.log")) ? readFileSync(join(s.out, "codex-status.log"), "utf8") : "(no status run)",
      String(await s.run().err()).slice(-4000),
      JSON.stringify(chatgpt.asked.map((x) => x.url)),
    ].join("\n---\n");

    // "a login its allowance's reading finds over is checked again, once, and the check says to sign in" (a Claude
    // subscription, as the Node case's `cc`)
    const claudeSaid = async () => [
      existsSync(join(s.out, "claude-status.log")) ? readFileSync(join(s.out, "claude-status.log"), "utf8") : "(no status run)",
      String(await s.run().err()).slice(-4000),
      JSON.stringify(anthropic.asked.map((x) => x.url)),
    ].join("\n---\n");
    assert.equal((await owner("POST", "/profiles/cc-over/check"))[0], 200);
    assert.equal((await owner("POST", "/profiles/cc-over/quota"))[0], 200);
    assert.equal(claudeChecks(), 1, await claudeSaid());
    claudeOver = true;
    await owner("POST", "/profiles/cc-over/quota");
    await given("checked again", async () => (await view("cc-over")).check?.state === "login", async () => JSON.stringify([await view("cc-over"), claudeChecks()]));
    await given("checked again, once", () => claudeChecks() === 2, claudeSaid);
    assert.ok(!("signedOut" in (await view("cc-over")).quota), "not kept");
    assert.equal((await owner("POST", "/profiles/cc-over/quota"))[0], 200);
    assert.equal(claudeChecks(), 2, `said already: reading it again does not check it again\n${await claudeSaid()}`);

    // A Codex subscription's login found over is said to sign in at once (`codexRevoked`) and never checked again
    // (accounts/index.ts `readQuota`: `codexLogin`, no `check`), so no app-server is started for a revoked login.
    assert.equal((await owner("POST", "/profiles/cx/check"))[0], 200);
    assert.equal((await owner("POST", "/profiles/cx/quota"))[0], 200);
    assert.equal(checks(), 1, await said());
    usage = [401, { error: { code: "token_revoked" } }];
    await owner("POST", "/profiles/cx/quota");
    await given("said to sign in", async () => (await view("cx")).check?.state === "login", async () => JSON.stringify([await view("cx"), checks(), chatgpt.asked.map((a) => a.url)]));
    assert.ok(!("signedOut" in (await view("cx")).quota), "not kept");
    assert.equal(checks(), 1, `a revoked Codex login is not checked again\n${await said()}`);
    assert.equal((await owner("POST", "/profiles/cx/quota"))[0], 200);
    assert.equal(checks(), 1, `said already: reading it again does not check it again\n${await said()}`);

    // "a revoked Codex login stays in the account check until the provider accepts it again" (all but the models its
    // check read, which a Codex subscription's check here reads of no app-server)
    const quota = (await owner("POST", "/profiles/cx/quota"))[1];
    assert.equal(quota.state, "unavailable");
    assert.equal(quota.signedOut, undefined, "the internal signal is not kept on quota");
    assert.equal((await owner("POST", "/profiles/cx/check"))[1].state, "login", "the CLI's local status is insufficient");
    await s.restart();
    assert.equal((await s.owner("POST", "/profiles/cx/check"))[1].state, "login", "the refusal survives a station restart");
    usage = [503, { error: "offline" }];
    await s.owner("POST", "/profiles/cx/quota");
    assert.equal((await view("cx")).check.state, "login", "a network failure does not clear the refusal");
    usage = [200, { rate_limit: { primary_window: { used_percent: 12 } } }];
    await s.owner("POST", "/profiles/cx/quota");
    await given("accepted again", async () => (await view("cx")).check?.state === "ok", s.run().err);
    assert.equal((await view("cx")).check.codexRevoked, undefined);

    // "profile checks and quotas are kept so a restart shows them at once"
    await given("the allowance kept", async () => (await view("cx")).quota?.windows?.[0]?.usedPercent === 12, s.run().err);
    usage = [503, { error: "offline" }];
    await s.restart();
    const kept = await view("cx");
    assert.deepEqual([kept.check.state, kept.quota.windows[0].usedPercent], ["ok", 12]);
    usage = [200, { rate_limit: { primary_window: { used_percent: 12 } } }];

    // "a profile just made has its allowance read at once, without waiting for a round"
    const before = usageAsked();
    assert.equal((await s.owner("PUT", "/profiles/linked", { name: "Linked", runtime: "codex", access: { kind: "subscription" }, home: "homes/linked" }))[0], 200);
    await given("the allowance read", async () => (await view("linked"))?.quota?.windows?.[0]?.usedPercent === 12, s.run().err);
    assert.equal(chatgpt.asked.filter((a, i) => i >= before && a.url.startsWith("/backend-api/wham/usage")).length >= 1, true);

    // "a Claude subscription has a Fast default only while its allowance says its usage credits are on"
    assert.equal((await s.owner("PUT", "/profiles/cf", { fast: true }))[0], 200);
    assert.equal((await view("cf")).fast, null, "not known yet");
    extra = false;
    await s.owner("POST", "/profiles/cf/quota");
    assert.equal((await view("cf")).fast, null, "credits off");
    extra = true;
    await s.owner("POST", "/profiles/cf/quota");
    assert.equal((await view("cf")).fast, true);
    extra = undefined;

    // "re-enabling a disabled subscription profile clears cooldown and triggers quota refresh" (all but the login's
    // cooldown and its sessions moved off, which the hub is told)
    assert.equal((await s.owner("PUT", "/profiles/cf", { enabled: false }))[0], 200);
    assert.equal((await view("cf")).enabled, false);
    const readBefore = anthropic.count((u) => u.startsWith("/api/oauth/usage"));
    assert.equal((await s.owner("PUT", "/profiles/cf", { enabled: true }))[0], 200);
    assert.equal((await view("cf")).enabled, true);
    await given("quota refreshed after re-enabling", () => anthropic.count((u) => u.startsWith("/api/oauth/usage")) > readBefore, s.run().err);

    // "a Claude subscription's limit reset is used as the installed Claude Code uses it, and wakes its account" (all
    // but the account's chats woken, which hub.allowanceReset is told)
    const redeem = (key: string, reset?: string) => s.owner("POST", "/profiles/cc/reset-quota", reset !== undefined ? { reset } : undefined, { "idempotency-key": key });
    const posts = () => anthropic.asked.filter((a) => a.method === "POST");
    const weekly = await redeem("weekly", "weekly");
    assert.equal(weekly[0], 409, JSON.stringify(weekly));
    assert.equal(posts().length, 0, "a kind it holds none of: nothing claimed");
    assert.deepEqual(await redeem("first", "full"), [200, { outcome: "reset" }]);
    const claim = posts()[0]!;
    assert.deepEqual(JSON.parse(claim.body), { program: "cedar_ember", grant_id: "launch-fable", request_id: createHash("sha256").update("first").digest("hex") });
    assert.equal(claim.headers.authorization, "Bearer claude-token");
    assert.equal(claim.headers["user-agent"], "claude-cli/2.1.321 (external, cli)");
    assert.equal((await redeem("second"))[0], 409, "none left now: said so");
    assert.equal(posts().length, 1, "nothing claimed");

    // "without an installed Claude Code a Claude subscription's reset is not asked"
    writeFileSync(join(s.out, "no-claude"), "1");
    const asked = anthropic.asked.length;
    assert.equal((await s.owner("POST", "/profiles/cf/reset-quota", undefined, { "idempotency-key": "k" }))[0], 503);
    assert.equal(anthropic.asked.length, asked);
  } finally {
    await s.close();
    await chatgpt.close();
    await anthropic.close();
  }
});
test("blackbox HTTP: allowances read of stand-in ChatGPT and Anthropic: a revoked Codex login checked again once and kept over a restart, one just made read at once, a Claude subscription's Fast and its limit reset", { skip, timeout: 120000 }, async () => { await case5; });

/// The machine's own logins (accounts-fakes.ts `machine`): its HOME with Claude Code's login kept in a file, `claude auth
/// status` saying `$HOME/claude-status.json` (asked as the machine's own once `$HOME/gate`, a FIFO where there is one,
/// is written to; asked of its home `$HOME/.claude`, as a profile's check asks it, `$HOME/claude-check.json` where there
/// is one), `codex login status` saying signed in where `$HOME/codex-logged-in` is (its login in no file: the
/// keychain's), what `signInCommands` says otherwise.
function machineCommands(home: string): string {
  const path = signInCommands();
  for (const cmd of ["claude", "codex"]) renameSync(join(path, cmd), join(path, `${cmd}-signin`));
  writeFileSync(join(path, "claude"), `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ] && [ -z "$CLAUDE_CONFIG_DIR" ]; then
  if [ -p "$HOME/gate" ]; then /bin/cat "$HOME/gate" >/dev/null; fi
  /bin/cat "$HOME/claude-status.json"; exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ] && [ "$CLAUDE_CONFIG_DIR" = "$HOME/.claude" ]; then
  if [ -f "$HOME/claude-check.json" ]; then /bin/cat "$HOME/claude-check.json"; else /bin/cat "$HOME/claude-status.json"; fi
  exit 0
fi
exec "$(dirname "$0")/claude-signin" "$@"
`);
  writeFileSync(join(path, "codex"), `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ] && [ "$CODEX_HOME" = "${home}/.codex" ]; then
  if [ -f "$HOME/codex-logged-in" ]; then echo "Logged in using ChatGPT"; exit 0; fi
  echo "Not logged in"; exit 1
fi
exec "$(dirname "$0")/codex-signin" "$@"
`);
  for (const cmd of ["claude", "codex"]) chmodSync(join(path, cmd), 0o755);
  // (the signing-in scripts take their own name from $0: called as `claude-signin`, they say they are `claude`)
  for (const cmd of ["claude", "codex"]) writeFileSync(join(path, `${cmd}-signin`), readFileSync(join(path, `${cmd}-signin`), "utf8").replace('case "$(basename "$0")" in', `case "${cmd}" in`));
  return path;
}

const case6 = lane(async () => {
  const anthropic = await upstream((req) => (req.url.startsWith("/v1/models") ? [200, { data: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5" }] }] : [404, {}]));
  const home = fresh("home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fake-access", expiresAt: 4102444800000 } }));
  writeFileSync(join(home, "claude-status.json"), JSON.stringify({ loggedIn: true, email: "b@x.com", subscriptionType: "pro" }));
  // (the check's own reading says no tier: the machine's login supplies it)
  writeFileSync(join(home, "claude-check.json"), JSON.stringify({ loggedIn: true, email: "b@x.com" }));
  writeFileSync(join(home, "codex-logged-in"), "1");
  const s = await station({ language: "zh", profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", env: { ANTHROPIC_API_KEY: "sk-very-secret-value" } }] }, {
    path: machineCommands(home), env: { HOME: home, STILLFAIL_ANTHROPIC_API: anthropic.base }, joined: ["ws-a", "ws-b"],
  });
  try {
    const { owner, view, profile } = s;
    // Kept elsewhere than a file: not one to use.
    const keychain = await owner("POST", "/profiles/machine", { runtime: "codex" });
    assert.equal(keychain[0], 400);
    assert.ok(String(keychain[1].error).includes("钥匙串"), JSON.stringify(keychain[1]));
    const made = await owner("POST", "/profiles/machine", { runtime: "claude" });
    assert.equal(made[0], 200, JSON.stringify(made[1]));
    assert.equal(made[1].id, "machine-claude");
    assert.equal(profile("machine-claude").machine, true);
    assert.equal(profile("machine-claude").name, "b@x.com");
    assert.equal(profile("machine-claude").access.kind, "subscription");
    assert.equal((await owner("POST", "/profiles/machine", { runtime: "claude" }))[0], 409);
    // Only its models are chosen here.
    assert.equal((await owner("PUT", "/profiles/machine-claude", { name: "renamed", models: ["claude-x"], access: { kind: "opencode-go", key: "k" } }))[0], 200);
    const mine = profile("machine-claude");
    assert.deepEqual([mine.name, mine.models, mine.access.kind, mine.machine], ["b@x.com", ["claude-x"], "subscription", true]);
    assert.equal((await view("machine-claude")).machine, true);
    await owner("POST", "/profiles/machine-claude/check");
    assert.equal((await view("machine-claude")).check.plan, "pro", "the machine's login supplies a tier missing from the check");
    assert.equal((await view("machine-claude")).email, "b@x.com");
    // How it runs: on by default, turned off and on here; other edits keep it.
    assert.equal((await view("machine-claude")).backgroundOnMessage, true);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { backgroundOnMessage: false }))[0], 200);
    assert.equal(profile("machine-claude").backgroundOnMessage, false);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { models: ["claude-y"] }))[0], 200);
    assert.equal((await view("machine-claude")).backgroundOnMessage, false);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { backgroundOnMessage: true }))[0], 200);
    assert.equal((await view("machine-claude")).backgroundOnMessage, true);
    // Claude Code Artifacts switch: on by default, toggled per profile, kept across other edits, validated.
    assert.equal((await view("machine-claude")).claudeArtifacts, true);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { claudeArtifacts: "no" }))[0], 400);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { claudeArtifacts: false }))[0], 200);
    assert.equal(profile("machine-claude").claudeArtifacts, false);
    assert.equal((await view("machine-claude")).claudeArtifacts, false);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { models: ["claude-z"] }))[0], 200);
    assert.equal((await view("machine-claude")).claudeArtifacts, false);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { claudeArtifacts: true }))[0], 200);
    assert.equal((await view("machine-claude")).claudeArtifacts, true);
    assert.equal((await owner("POST", "/profiles/machine-claude/login"))[0], 400);
    // Stopped: the profile goes; it can be made again from the machine's login.
    assert.equal((await owner("DELETE", "/profiles/machine-claude"))[0], 200);
    assert.equal(profile("machine-claude"), undefined);
    assert.equal((await owner("POST", "/profiles/machine", { runtime: "claude" }))[0], 200);

    // "PUT /profiles/:id disabledModels toggles per-profile models ..." (a machine login's too)
    await owner("POST", "/profiles/machine-claude/check");
    assert.deepEqual((await view("machine-claude")).models, ["claude-opus-5-5", "claude-sonnet-5"]);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { disabledModels: ["claude-opus-5-5"] }))[0], 200);
    assert.deepEqual((await view("machine-claude")).models, ["claude-sonnet-5"]);
    assert.deepEqual((await view("machine-claude")).disabledModels, ["claude-opus-5-5"]);

    // Where it serves is chosen here as for any profile (accounts/index.ts `putProfile`): legacy `workspaces` written
    // as `withheld`, a `withheld` kept to the station's workspaces once each; never itself turned off for it.
    const where = () => { const p = profile("machine-claude"); return [p.withheld, "workspaces" in p, p.enabled]; };
    assert.equal((await owner("PUT", "/profiles/machine-claude", { workspaces: ["ws-b"] }))[0], 200);
    assert.deepEqual(where(), [["ws-a"], false, undefined]);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { workspaces: null }))[0], 200);
    assert.deepEqual(where(), [["ws-a", "ws-b"], false, undefined]);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { withheld: ["unknown", "ws-a", "ws-a"] }))[0], 200);
    assert.deepEqual(where(), [["ws-a"], false, undefined]);
    assert.equal((await owner("PUT", "/profiles/machine-claude", { withheld: ["w1", "ws-a", "ws-b"] }))[0], 200);
    assert.deepEqual(where(), [["w1", "ws-a", "ws-b"], false, undefined], "withheld everywhere, still on");
  } finally {
    await s.close();
    await anthropic.close();
  }
});
test("blackbox HTTP: a profile on the machine's own login: made from a login kept in a file, its models chosen, never renamed or signed in, its switches, stopped and made again", { skip, timeout: 120000 }, async () => { await case6; });

const case7 = lane(async () => {
  const anthropic = await upstream((req) => (req.url.startsWith("/v1/models") ? [200, { data: [{ id: "claude-opus-5-5" }] }] : [404, {}]));
  const listed = () => anthropic.count((u) => u.startsWith("/v1/models"));
  const credentials = (more: object = {}) => JSON.stringify({ claudeAiOauth: { accessToken: "fake-access", expiresAt: 4102444800000, ...more } });
  try {
    // "a profile on the machine's login is signed in where the machine's is, and checked again when that login changes"
    {
      const home = fresh("home");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude/.credentials.json"), credentials());
      writeFileSync(join(home, "claude-status.json"), JSON.stringify({ loggedIn: true, email: "b@x.com", subscriptionType: "pro" }));
      const s = await station({ language: "zh" }, { path: machineCommands(home), env: { HOME: home, STILLFAIL_ANTHROPIC_API: anthropic.base } });
      try {
        const { owner, view } = s;
        // (the machine's logins read again as a profile on its Codex login is asked for: accounts/index.ts `machineProfile`)
        const readAgain = async () => assert.equal((await owner("POST", "/profiles/machine", { runtime: "codex" }))[0], 400);
        assert.equal((await owner("POST", "/profiles/machine", { runtime: "claude" }))[0], 200);
        // Its home holds no login: the command is the machine's own.
        assert.equal((await view("machine-claude")).loginCommand, "claude auth login");
        await given("checked once made", () => listed() >= 1);
        await given("the check kept", async () => (await view("machine-claude")).check?.state === "ok");
        const made = listed();
        // Read again with nothing changed: not checked again.
        await readAgain();
        assert.equal((await owner("POST", "/profiles/machine-claude/check"))[0], 200);
        assert.equal(listed(), made + 1, "only the check asked by hand");
        // The account stayed the same but its tier changed: its profile must be checked again too.
        writeFileSync(join(home, "claude-status.json"), JSON.stringify({ loggedIn: true, email: "b@x.com", subscriptionType: "max" }));
        await readAgain();
        await given("the changed tier is shown", async () => (await view("machine-claude")).check?.plan === "max");
        // The check's own reading still says max; the machine's own login can identify the former 20x as Ultra.
        writeFileSync(join(home, ".claude/.credentials.json"), credentials({ rateLimitTier: "default_claude_max_20x" }));
        await readAgain();
        await given("the Ultra tier is shown", async () => (await view("machine-claude")).check?.plan === "ultra");
        // Signed out in a terminal: checked again.
        writeFileSync(join(home, "claude-status.json"), JSON.stringify({ loggedIn: false }));
        await readAgain();
        await given("checked again, signed out", async () => (await view("machine-claude")).check?.state === "login");
      } finally {
        await s.close();
      }
    }
    // "the first machine login reading updates a profile checked before its tier was known"
    {
      const home = fresh("home");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude/.credentials.json"), credentials({ rateLimitTier: "default_claude_max_20x" }));
      writeFileSync(join(home, "claude-status.json"), JSON.stringify({ loggedIn: true, subscriptionType: "max" }));
      // (the machine's own reading held until the profile was checked)
      execFileSync("mkfifo", [join(home, "gate")]);
      const s = await station({
        language: "zh", profiles: [{ id: "machine-claude", name: "Claude", runtime: "claude", home: "homes/machine-claude", access: { kind: "subscription" }, machine: true }],
      }, { path: machineCommands(home), env: { HOME: home, STILLFAIL_ANTHROPIC_API: anthropic.base } });
      try {
        const { owner, view } = s;
        assert.equal((await owner("POST", "/profiles/machine-claude/check"))[0], 200);
        assert.equal((await view("machine-claude")).check.plan, "max");
        writeFileSync(join(home, "gate"), "go");
        await given("the machine's first tier reading", async () => (await view("machine-claude")).check?.plan === "ultra");
      } finally {
        await s.close();
      }
    }
  } finally {
    await anthropic.close();
  }
});
test("blackbox HTTP: a profile on the machine's login is signed in where the machine's is, checked again as that login changes, and the first reading's tier taken", { skip, timeout: 120000 }, async () => { await case7; });

const case8 = lane(async () => {
  const s = await station({
    profiles: [
      { id: "cc", runtime: "claude", home: "homes/cc", withheld: ["w2"] },
      { id: "cx", runtime: "codex", home: "homes/cx" },
      { id: "sh-cue", runtime: "claude", access: { kind: "subscription" }, home: "homes/sh-cue", share: { id: "sh-cue", borrowed: true, host: "6".repeat(64), email: "cue@example.com", workspaces: ["w2"] } },
    ],
    connects: [],
  }, { joined: ["w2", "w3"] });
  try {
    const listed = async (by: Ask) => {
      const [status, ov] = await by("GET", "/overview");
      assert.equal(status, 200, JSON.stringify(ov));
      return (ov.profiles ?? []).map((p: any) => [p.id, p.serves]);
    };
    assert.deepEqual((await listed(s.owner)).map((p: any) => p[0]), ["cc", "cx"]);
    // The station's own withheld one stays listed, so its admins can turn it on.
    assert.deepEqual(await listed(s.as("w2", "admin", "guest@example.com")), [["cc", false], ["cx", true], ["sh-cue", true]]);
    assert.deepEqual((await listed(s.as("w3", "admin", "guest@example.com"))).map((p: any) => p[0]), ["cc", "cx"]);
  } finally {
    await s.close();
  }
});
test("blackbox HTTP: a copy of another station's profile is listed only to the workspaces that station lends it in", { skip, timeout: 60000 }, async () => { await case8; });
