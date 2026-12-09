// Black-box HTTP member-door parity tests (Batch 9B): accounts & profile routes
// (corresponds to station/test/accounts-routes.test.ts: PUT /profiles/:id disable/re-enable
// without losing key, withheld workspace scoping for joined workspaces, PUT /auto-chats,
// PUT /runtimes disable/enable runtime refusing disabled runtime on POST /sessions, and RBAC)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: PUT /profiles/:id (enabled, withheld), PUT /auto-chats & PUT /runtimes enforce RBAC and config persistence", { skip, timeout: 60000 }, async () => {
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
    assert.equal(readJson(join(a.data, "config.json"))?.profiles?.find((x: any) => x.id === "cc")?.enabled, true);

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
