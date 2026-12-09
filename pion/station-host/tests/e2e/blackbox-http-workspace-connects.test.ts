// Black-box HTTP member-door parity tests (Batch 10): Feishu connects & registrations routes
// (corresponds to station/test/workspace-connects.test.ts: POST /feishu/connects, POST /feishu/verify,
// POST /feishu/registrations, DELETE /feishu/registrations/:id, PUT /feishu/connects/:id/secret
// RBAC, payload validation, 404 & workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /feishu/{connects,verify,registrations,connects/:id/secret} enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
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

    // 1. Viewer refused 403 across all Feishu mutation routes.
    assert.equal((await ask(homeViewer, "POST", "/feishu/connects", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/feishu/verify", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/feishu/registrations", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/feishu/registrations/no-such")).status, 403);
    assert.equal((await ask(homeViewer, "PUT", "/feishu/connects/no-such/secret", { appSecret: "s" })).status, 403);

    // 2. Owner validation errors -> 400 & unknown resource -> 404.
    assert.equal((await ask(homeOwner, "POST", "/feishu/connects", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/feishu/connects", {})).status, 400);
    const fv = await ask(homeOwner, "POST", "/feishu/verify", {});
    assert.equal(fv.status, 200, fv.text);
    assert.equal(fv.json?.identity, null, fv.text);
    assert.ok(Array.isArray(fv.json?.errors) && fv.json.errors.length > 0, fv.text);
    assert.equal((await ask(homeOwner, "DELETE", "/feishu/registrations/no-such")).status, 404);
    assert.equal((await ask(homeOwner, "PUT", "/feishu/connects/no-such/secret", { appSecret: "s" })).status, 404);

    // 3. Joined workspace owner also gets 404 on unknown/other-workspace resources and 400 on bad payloads.
    assert.equal((await ask(joinedOwner, "DELETE", "/feishu/registrations/no-such")).status, 404);
    assert.equal((await ask(joinedOwner, "PUT", "/feishu/connects/no-such/secret", { appSecret: "s" })).status, 404);
    assert.equal((await ask(joinedOwner, "POST", "/feishu/connects", {})).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: live Feishu verify, connect creation & secret update against mock OpenAPI
  {
    const feishuApi = createServer((req, res) => {
      const url = req.url ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      if (url.includes("/open-apis/auth/v3/tenant_access_token/internal")) {
        res.end(JSON.stringify({ code: 0, msg: "ok", tenant_access_token: "t-feishu-token-1", expire: 7200 }));
        return;
      }
      if (url.includes("/open-apis/bot/v3/info")) {
        res.end(JSON.stringify({ code: 0, msg: "ok", bot: { open_id: "ou_bot_1", app_name: "Feishu Test Bot", activate_status: 2 } }));
        return;
      }
      if (url.includes("/callback/ws/endpoint")) {
        res.end(JSON.stringify({ code: 0, data: { URL: "wss://127.0.0.1:1/ws" } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, msg: "ok" }));
    });
    await new Promise<void>((r) => feishuApi.listen(0, "127.0.0.1", r));
    const feishuBase = `http://127.0.0.1:${(feishuApi.address() as AddressInfo).port}`;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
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
      STILLFAIL_FEISHU_API: feishuBase,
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

      // 1. POST /feishu/verify against mock OpenAPI returns bot identity with zero errors.
      const verified = await ask("POST", "/feishu/verify", { appId: "cli_a1b2c3d4e5f6", appSecret: "sec_initial", domain: "feishu" });
      assert.equal(verified.status, 200, verified.text);
      assert.equal(verified.json?.identity?.botName, "Feishu Test Bot", verified.text);
      assert.deepEqual(verified.json?.errors ?? [], []);

      // 2. POST /feishu/connects creates a Feishu connect persisted in config.json.
      const created = await ask("POST", "/feishu/connects", {
        name: "Feishu Test Bot",
        feishu: { appId: "cli_a1b2c3d4e5f6", appSecret: "sec_initial", domain: "feishu" },
        bind: { runtime: "claude", profile: "cc", model: "claude-opus-5-5" },
      });
      assert.equal(created.status, 200, created.text);
      const createdId = created.json?.id ?? readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.kind === "feishu")?.id;
      assert.ok(typeof createdId === "string" && createdId.length > 0, created.text);
      assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === createdId)?.feishu?.appSecret, "sec_initial");

      // 3. PUT /feishu/connects/:id/secret rotates the secret in config.json.
      const rotated = await ask("PUT", `/feishu/connects/${encodeURIComponent(createdId)}/secret`, { appSecret: "sec_rotated_2" });
      assert.equal(rotated.status, 200, rotated.text);
      assert.equal(readJson(join(a.data, "config.json"))?.connects?.find((c: any) => c.id === createdId)?.feishu?.appSecret, "sec_rotated_2");

      // 4. DELETE /connects/:id cleans up the connect.
      assert.equal((await ask("DELETE", `/connects/${encodeURIComponent(createdId)}`)).status, 200);
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      feishuApi.closeAllConnections();
      await new Promise<void>((r) => feishuApi.close(() => r()));
    }
  }
});
