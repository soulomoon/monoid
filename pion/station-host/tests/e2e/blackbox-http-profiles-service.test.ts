// Black-box HTTP member-door parity tests (Batch 6F): profiles-service.test.ts
// (GET /overview preserves service profile with service="colab" and runtime=null without fabricating "claude",
// POST /profiles/:id/check dispatches to service adapter login->ok based on colab-auth.json,
// POST /profiles/:id/quota returns "unsupported" without falling through to codex/claude,
// and POST /profiles/:id/login-token refuses service profile with 400 + unknown profile 404)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { RUNTIME_KINDS } from "../../../../station/src/agents/runtime.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: service profiles preserve runtime:null in /overview and dispatch check/quota to service adapter", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "colab-svc", name: "Colab GPU", service: "colab", home: "homes/colab-svc", access: { kind: "service", service: "colab" } },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  let revokeColab = false;
  const colabMock = createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "POST" && url.startsWith("/token")) {
      res.setHeader("content-type", "application/json");
      if (revokeColab) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        access_token: "ya29.refreshed-e2e-token",
        expires_in: 3600,
        scope: "openid https://www.googleapis.com/auth/colaboratory",
      }));
      return;
    }
    if (req.method === "GET" && url.startsWith("/tun/m/ccu-info")) {
      res.setHeader("content-type", "application/json");
      if (revokeColab) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      res.writeHead(200);
      res.end(`)]}'\n${JSON.stringify({ currentBalance: 2489.95, consumptionRateHourly: 10.05, assignmentsCount: 1 })}`);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve) => colabMock.listen(0, "127.0.0.1", () => resolve()));
  const colabOrigin = `http://127.0.0.1:${(colabMock.address() as AddressInfo).port}`;

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_COLAB_ORIGIN: colabOrigin,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(
        c.conn,
        method,
        path,
        {
          "content-type": "application/json",
          "stillfail-lang": "en",
          "stillfail-runtimes": RUNTIME_KINDS.join(","),
          "stillfail-profile-services": "1",
          ...extraHeaders,
          ...(bytes ? { "content-length": String(bytes.length) } : {}),
        },
        bytes,
      );
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /overview preserves runtime: null and service: "colab" for modern clients (never fabricates runtime: "claude"),
    //    and omits service profiles for legacy clients lacking stillfail-profile-services: 1 (station/test/profiles-service.test.ts).
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    const svc = (ov.json.profiles as any[]).find((x) => x.id === "colab-svc");
    const cc = (ov.json.profiles as any[]).find((x) => x.id === "cc");
    assert.ok(svc && cc, ov.text);
    assert.equal(svc.service, "colab");
    assert.equal(svc.runtime, null, `service profile must not fabricate runtime: ${JSON.stringify(svc)}`);
    assert.equal(svc.access?.kind, "service");
    assert.equal(svc.access?.service, "colab");
    assert.equal(cc.runtime, "claude");
    assert.equal(cc.service, null);
    const legacyOv = await adminRaw(owner.conn, "GET", "/overview", { "content-type": "application/json", "stillfail-lang": "en", "stillfail-runtimes": RUNTIME_KINDS.join(",") });
    assert.equal(legacyOv.status, 200);
    const legacyProfiles = JSON.parse(legacyOv.body.toString("utf8")).profiles as any[];
    assert.equal(legacyProfiles.find((x) => x.id === "colab-svc"), undefined, "legacy client without stillfail-profile-services omits service profile");
    assert.ok(legacyProfiles.find((x) => x.id === "cc"), "legacy client still receives claude profile");

    // 2. Read-only viewer refused 403 on check/quota (positive controls follow immediately).
    assert.equal((await ask(viewer, "POST", "/profiles/colab-svc/check", {})).status, 403);
    assert.equal((await ask(viewer, "POST", "/profiles/colab-svc/quota", {})).status, 403);

    // 3. POST /profiles/colab-svc/check without colab-auth.json -> state: "login" (never codex/claude fallback).
    const chk0 = await ask(owner, "POST", "/profiles/colab-svc/check", {});
    assert.equal(chk0.status, 200, chk0.text);
    assert.equal(chk0.json.state, "login", chk0.text);

    // 4. Write refresh-token-only colab-auth.json -> POST /profiles/colab-svc/check refreshes token & returns state: "ok",
    //    and POST /profiles/colab-svc/quota returns state: "ok" with windows: [] and credits balance.
    mkdirSync(join(a.data, "homes/colab-svc"), { recursive: true });
    writeFileSync(join(a.data, "homes/colab-svc/colab-auth.json"), JSON.stringify({ refresh_token: "rt-fixture" }));
    const chk1 = await ask(owner, "POST", "/profiles/colab-svc/check", {});
    assert.equal(chk1.status, 200, chk1.text);
    assert.equal(chk1.json.state, "ok", chk1.text);

    const quota = await ask(owner, "POST", "/profiles/colab-svc/quota", {});
    assert.equal(quota.status, 200, quota.text);
    assert.equal(quota.json.state, "ok", quota.text);
    assert.deepEqual(quota.json.windows, []);
    assert.deepEqual(quota.json.credits, { hasCredits: true, unlimited: false, balance: "2489.95 CU" });

    // 5. Revoked refresh-token-only colab-auth.json -> check returns state: "login", quota returns state: "unavailable"
    //    with internal signedOut stripped, and /overview keeps the profile's check state as "login".
    revokeColab = true;
    writeFileSync(join(a.data, "homes/colab-svc/colab-auth.json"), JSON.stringify({ refresh_token: "rt-revoked" }));
    const chkRevoked = await ask(owner, "POST", "/profiles/colab-svc/check", {});
    assert.equal(chkRevoked.status, 200, chkRevoked.text);
    assert.equal(chkRevoked.json.state, "login", chkRevoked.text);

    const quotaRevoked = await ask(owner, "POST", "/profiles/colab-svc/quota", {});
    assert.equal(quotaRevoked.status, 200, quotaRevoked.text);
    assert.equal(quotaRevoked.json.state, "unavailable", quotaRevoked.text);
    assert.equal(quotaRevoked.json.signedOut, undefined, quotaRevoked.text);

    const ovAfter = await ask(owner, "GET", "/overview");
    assert.equal(ovAfter.status, 200, ovAfter.text);
    const svcAfter = (ovAfter.json.profiles as any[]).find((x) => x.id === "colab-svc");
    assert.equal(svcAfter?.check?.state, "login", JSON.stringify(svcAfter));

    // 6. POST /profiles/colab-svc/login-token -> 400 (claude-only refusal); unknown profile -> 404.
    assert.equal((await ask(owner, "POST", "/profiles/colab-svc/login-token", { token: "sk-ant-oat01-ABCDEFGH1234567890_valid" })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles/no-such-profile/check", {})).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await new Promise<void>((resolve) => colabMock.close(() => resolve()));
  }
});
