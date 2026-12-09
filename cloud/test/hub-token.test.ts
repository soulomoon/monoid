import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { MOVE_SKIPPED } from "../src/directory/types";
import { HUB_JWT_TYPE, generateHubSigningSeed, hubPublicKeyFromSeed, normalizeHubUrl, signHubJwtWithSeed } from "../src/grants.ts";
import { harness } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

function b64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, "base64"));
}

async function ed25519Key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function enrollStation(h: Harness, token: string) {
  const station = await ed25519Key();
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const res = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0" }),
  });
  assert.equal(res.status, 200);
  return station;
}

async function signStationPost(h: Harness, station: { id: string; sign: (m: string) => Promise<string> }, path: string, tag: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const sig = await station.sign(`${tag}:${h.origin}:${station.id}:${ts}:${digest}`);
  return h.fetch(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-stillfail-station": station.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": sig,
    },
    body,
  });
}

function verifyHubJwt(token: string, keys: Array<{ kid: string; public_key: string }>) {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(b64urlDecode(parts[0]!)).toString("utf8"));
  const payload = JSON.parse(Buffer.from(b64urlDecode(parts[1]!)).toString("utf8"));
  const sigBytes = b64urlDecode(parts[2]!);
  assert.equal(header.alg, "ML-DSA-87");
  assert.equal(header.typ, HUB_JWT_TYPE);
  assert.equal(sigBytes.length, 4627);
  const matched = keys.find((k) => k.kid === header.kid);
  assert.ok(matched, `expected key ${header.kid} in published keyset`);
  const pubBytes = b64urlDecode(matched!.public_key);
  assert.equal(pubBytes.length, 2592);
  const ok = ml_dsa87.verify(sigBytes, new TextEncoder().encode(`${parts[0]}.${parts[1]}`), pubBytes);
  assert.equal(ok, true, "ML-DSA-87 JWT signature must verify");
  return { header, payload };
}

test("signHubJwtWithSeed: signs pure post-quantum ML-DSA-87 monoid-hub+jwt and normalizes URLs", () => {
  const seed = generateHubSigningSeed();
  const pubB64 = hubPublicKeyFromSeed(seed);
  assert.equal(b64urlDecode(pubB64).length, 2592, "FIPS 204 ML-DSA-87 raw public key is 2592 bytes");

  const pkSha256 = "a".repeat(64);
  const signed = signHubJwtWithSeed(seed, {
    role: "client",
    sub: "cli-aaaa",
    account: "lin@example.com",
    readOnly: true,
    workspaces: ["ws-1", "ws-2"],
    pk_sha256: pkSha256,
  }, "hub-k1");

  const { header, payload } = verifyHubJwt(signed.token, [{ kid: "hub-k1", public_key: pubB64 }]);
  assert.equal(header.kid, "hub-k1");
  assert.equal(payload.role, "client");
  assert.equal(payload.sub, "cli-aaaa");
  assert.equal(payload.account, "lin@example.com");
  assert.equal(payload.readOnly, true);
  assert.deepEqual(payload.workspaces, ["ws-1", "ws-2"]);
  assert.equal("admin_workspaces" in payload, false);
  assert.equal(payload.pk_sha256, pkSha256);
  assert.equal(payload.exp, signed.expires_at);

  assert.equal(normalizeHubUrl("https://hub.example.test"), "wss://hub.example.test/v1/hub/ws");
  assert.equal(normalizeHubUrl("wss://hub.example.test/custom"), "wss://hub.example.test/custom");
  assert.equal(normalizeHubUrl("http://127.0.0.1:8080"), "ws://127.0.0.1:8080/v1/hub/ws");
  assert.equal(normalizeHubUrl("http://hub.example.test", false), null);
  assert.equal(normalizeHubUrl("ftp://hub.example.test"), null);
});

test("admin-managed Hub config, workspace allowlist, dynamic ML-DSA-87 key rotation, and station/client auto-JWT", async () => {
  // Zero Hub env vars configured on Workers!
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const alice = h.as(aliceTokens);
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);

    // Non-admin cannot reach admin hub routes.
    assert.equal((await bob("GET", "/v1/admin/hub")).status, 404);

    // Create two workspaces as alice.
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "Alpha" })).json()) as any).id as string;
    const ws2 = ((await (await alice("POST", "/v1/workspaces", { name: "Beta" })).json()) as any).id as string;
    assert.ok(ws1 && ws2);

    // Enroll a station into ws1.
    const enr = (await (await alice("POST", `/v1/workspaces/${ws1}/enrollments`, { name: "st-1" })).json()) as any;
    const st = await enrollStation(h, enr.token);

    // Open station presence socket to observe live state pushes.
    const connectTs = h.now();
    const connectSig = await st.sign(`stillfail-station-connect-v1:${h.origin}:${st.id}:${connectTs}`);
    const wsRes = await h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": st.id,
        "x-stillfail-ts": String(connectTs),
        "x-stillfail-signature": connectSig,
        "x-stillfail-version": "0.5.0",
      },
    });
    assert.equal(wsRes.status, 101);
    const ws = wsRes.webSocket!;
    const stateFrames: any[] = [];
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "state") stateFrames.push(msg);
      } catch {}
    });
    ws.accept();
    await h.settled();
    await h.heard(ws);
    assert.ok(stateFrames.length >= 1);
    assert.equal(stateFrames.at(-1).hub, undefined, "no hub pushed before admin configures it");

    // Public keys endpoint dynamically generates an ML-DSA-87 signing key with zero env vars.
    const keysRes1 = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; alg: string; public_key: string }> };
    assert.equal(keysRes1.keys.length, 1);
    assert.equal(keysRes1.keys[0]!.alg, "ML-DSA-87");
    assert.equal(b64urlDecode(keysRes1.keys[0]!.public_key).length, 2592);

    // Admin GET /v1/admin/hub exposes public metadata & cloud_url, never signing_seed or static tokens.
    const initialCfg = (await (await admin("GET", "/v1/admin/hub")).json()) as any;
    assert.equal(initialCfg.url, "");
    assert.equal(initialCfg.mode, "allowlist");
    assert.equal(initialCfg.key_id, keysRes1.keys[0]!.kid);
    assert.equal(initialCfg.cloud_url, h.origin);
    assert.equal("keys_url" in initialCfg, false);
    assert.equal("signing_seed" in initialCfg, false);

    // Before URL is configured, token endpoints return 404 hub_not_configured.
    const pkSha = "b".repeat(64);
    assert.equal((await alice("POST", "/v1/hub/token", { pk_sha256: pkSha })).status, 404);
    assert.equal((await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: pkSha })).status, 404);

    // Admin configures Hub URL in allowlist mode.
    const cfgRes = await admin("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" });
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as any;
    assert.equal(cfg.url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(cfg.mode, "allowlist");

    // Still not allowlisted -> /v1/me has no hub_url and token endpoints return 403 hub_not_enabled.
    const meBefore = (await (await alice("GET", "/v1/me")).json()) as any;
    assert.equal(meBefore.hub_url, undefined);
    assert.equal(meBefore.workspaces.every((w: any) => w.hub_url === undefined), true);
    assert.equal((await alice("POST", "/v1/hub/token", { pk_sha256: pkSha })).status, 403);
    assert.equal((await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: pkSha })).status, 403);

    // Admin enables Hub allowlist ONLY for ws1.
    const beforeFrames = stateFrames.length;
    const toggleRes = await admin("POST", `/v1/admin/workspaces/${ws1}/hub`, { enabled: true });
    assert.equal(toggleRes.status, 200);
    assert.deepEqual(await toggleRes.json(), { id: ws1, hub_enabled: true });
    await h.settled();
    await h.heard(ws);

    // Station presence socket immediately receives updated state frame with hub routing!
    assert.ok(stateFrames.length > beforeFrames, "station received pushed state frame");
    assert.deepEqual(stateFrames.at(-1).hub, { url: "wss://hub.example.test/v1/hub/ws", workspaces: [ws1] });

    // /v1/me advertises hub_url ONLY on ws1, NOT ws2.
    const meAllow = (await (await alice("GET", "/v1/me")).json()) as any;
    const meWs1 = meAllow.workspaces.find((w: any) => w.id === ws1);
    const meWs2 = meAllow.workspaces.find((w: any) => w.id === ws2);
    assert.equal(meWs1.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(meWs2.hub_url, undefined);

    // Client ML-DSA-87 JWT includes ONLY allowlisted ws1, verifies against /.well-known/monoid-hub-keys.
    const cliTokRes = await alice("POST", "/v1/hub/token", { pk_sha256: pkSha });
    assert.equal(cliTokRes.status, 200);
    const cliTok = (await cliTokRes.json()) as any;
    assert.deepEqual(cliTok.workspaces, [ws1]);
    const cliVerified = verifyHubJwt(cliTok.token, keysRes1.keys);
    assert.equal(cliVerified.payload.role, "client");
    assert.equal(cliVerified.payload.account, meAllow.user.sub, "client Hub JWT account claim carries real user sub, not email");
    assert.deepEqual(cliVerified.payload.workspaces, [ws1]);
    assert.deepEqual(cliVerified.payload.admin_workspaces, [ws1]);
    assert.equal(cliVerified.payload.pk_sha256, pkSha);

    for (const [workspace, role] of [[ws1, "member"], [ws2, "admin"]]) {
      const invite = await alice("POST", `/v1/workspaces/${workspace}/invitations`, { email: "bob@example.test", role });
      assert.equal(invite.status, 200);
      const { token } = await invite.json() as { token: string };
      assert.equal((await bob("POST", "/v1/invitations/accept", { token })).status, 200);
    }
    const bobToken = async (workspace?: string) => {
      const response = await bob("POST", "/v1/hub/token", { pk_sha256: pkSha, workspace });
      assert.equal(response.status, 200);
      const { token } = await response.json() as { token: string };
      return verifyHubJwt(token, keysRes1.keys).payload;
    };
    assert.deepEqual((await bobToken()).admin_workspaces, [], "admin of a disabled workspace receives no write grants");
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws2}/hub`, { enabled: true })).status, 200);
    const mixed = await bobToken();
    assert.deepEqual(new Set(mixed.workspaces), new Set([ws1, ws2]));
    assert.deepEqual(mixed.admin_workspaces, [ws2]);
    assert.deepEqual((await bobToken(ws1)).admin_workspaces, []);
    assert.deepEqual((await bobToken(ws2)).admin_workspaces, [ws2]);
    assert.equal((await admin("POST", `/v1/admin/workspaces/${ws2}/hub`, { enabled: false })).status, 200);

    // Station ML-DSA-87 JWT signed via station key, role="station", sub=st.id, verifies against /.well-known/monoid-hub-keys!
    const stPkSha = "c".repeat(64);
    const stTokRes = await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: stPkSha });
    assert.equal(stTokRes.status, 200);
    const stTok = (await stTokRes.json()) as any;
    assert.equal(stTok.hub_url, "wss://hub.example.test/v1/hub/ws");
    assert.equal(stTok.station, st.id);
    assert.deepEqual(stTok.workspaces, [ws1]);
    const stVerified = verifyHubJwt(stTok.token, keysRes1.keys);
    assert.equal(stVerified.payload.role, "station");
    assert.equal(stVerified.payload.sub, st.id);
    assert.deepEqual(stVerified.payload.workspaces, [ws1]);
    assert.equal("admin_workspaces" in stVerified.payload, false);
    assert.equal(stVerified.payload.pk_sha256, stPkSha);

    // Rotate ML-DSA-87 key dynamically: /.well-known/monoid-hub-keys publishes BOTH new + previous key (24h grace).
    const rotRes = await admin("POST", "/v1/admin/hub/rotate-key", {});
    assert.equal(rotRes.status, 200);
    const rotated = (await rotRes.json()) as any;
    assert.notEqual(rotated.key_id, initialCfg.key_id);
    assert.equal(rotated.prev_key_id, initialCfg.key_id);

    const keysRes2 = (await (await h.fetch("/.well-known/monoid-hub-keys")).json()) as { keys: Array<{ kid: string; public_key: string }> };
    assert.equal(keysRes2.keys.length, 2);
    assert.equal(keysRes2.keys[0]!.kid, rotated.key_id);
    assert.equal(keysRes2.keys[1]!.kid, initialCfg.key_id);

    // Old station token still verifies under previous key; newly minted token verifies under new active key.
    verifyHubJwt(stTok.token, keysRes2.keys);
    const stTok2 = (await (await signStationPost(h, st, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: stPkSha })).json()) as any;
    const stVerified2 = verifyHubJwt(stTok2.token, keysRes2.keys);
    assert.equal(stVerified2.header.kid, rotated.key_id);

    // Mode "all" enables ws2 as well; mode "off" clears hub from station state frame.
    assert.equal((await admin("POST", "/v1/admin/hub", { mode: "all" })).status, 200);
    const meAll = (await (await alice("GET", "/v1/me")).json()) as any;
    assert.equal(meAll.workspaces.every((w: any) => w.hub_url === "wss://hub.example.test/v1/hub/ws"), true);

    const beforeOff = stateFrames.length;
    assert.equal((await admin("POST", "/v1/admin/hub", { mode: "off" })).status, 200);
    await h.settled();
    await h.heard(ws);
    assert.ok(stateFrames.length > beforeOff);
    assert.equal(stateFrames.at(-1).hub, undefined, "turning Hub off removes hub from station state frame");

    // Admin workspace list reports hub_enabled and audit records all 3 actions.
    const adminWs = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces as any[];
    assert.equal(adminWs.find((w) => w.id === ws1).hub_enabled, true);
    assert.equal(adminWs.find((w) => w.id === ws2).hub_enabled, false);
    const auditActions = (((await (await admin("GET", "/v1/admin/audit")).json()) as any).audit as any[]).map((a) => a.action);
    assert.ok(auditActions.includes("hub.config"));
    assert.ok(auditActions.includes("workspace.hub"));
    assert.ok(auditActions.includes("hub.rotate_key"));

    // URL validation matches station/client rules (no userinfo, no non-loopback ws://) and hub_config is skipped on cloud move.
    assert.equal(normalizeHubUrl("wss://user:pass@hub.example.com/v1/hub/ws", true), null);
    assert.equal(normalizeHubUrl("ws://hub.example.com/v1/hub/ws", true), null);
    assert.equal(normalizeHubUrl("http://hub.example.com", true), null);
    assert.equal(normalizeHubUrl("http://127.0.0.1:8080", false), "ws://127.0.0.1:8080/v1/hub/ws");
    assert.equal(normalizeHubUrl("https://hub.example.com", false), "wss://hub.example.com/v1/hub/ws");
    assert.equal(MOVE_SKIPPED.has("hub_config"), true);

    ws.close(1000, "done");
  } finally {
    await h.close();
  }
});

test("Cloud trusts only the default L4ES origin without an explicit allowlist", async (t) => {
  const first = "https://sandbox.l4es.dev";
  const wakeToken = "sbx_wake_default_example";
  const calls: string[] = [];
  const h = await harness({ l4es: {
    respond: (request) => {
      calls.push(request.url);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: '{"workspace_id":21,"workspace_name":"Example Compute"}',
      };
    },
  } });
  t.after(() => h.close());
  const owner = h.as(await h.login("alice"));
  const ws = (await (await owner("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string }).id;
  const path = `/v1/workspaces/${ws}/l4es`;

  const blocked = await owner("PUT", path, { url: "https://other.example.com", wake_token: wakeToken });
  assert.equal(blocked.status, 400);
  assert.equal((await blocked.json() as { error: string }).error, "l4es_invalid_url");
  assert.deepEqual(calls, []);

  const bound = await owner("PUT", path, { wake_token: wakeToken });
  assert.equal(bound.status, 200);
  assert.equal((await bound.json() as { l4es: { url: string } }).l4es.url, first);
  assert.deepEqual(calls, [first + "/v1/wake/whoami"]);
});

test("Workspace L4ES bindings verify the token and gate Hub wakes by workspace, station and organization", async (t) => {
  const first = "https://sandbox.l4es.dev";
  const custom = "https://l4es.example.test";
  const token = "sbx_wake_first_example";
  const replacement = "sbx_wake_second_example";
  const hubKey1 = makeHubIdentityKey();
  const hubKey2 = makeHubIdentityKey();
  let publishedHubKeys = [hubKey1];
  let hubIdentityUnavailable = false;
  const calls: { url: string; method: string; token: string | undefined; body: string }[] = [];
  let wakeAnswer = { status: 202, body: '{"status":"retry","code":"starting","retry_after_ms":1000}' };
  const h = await harness({
    hubIdentity: (request) => {
      if (request.url === "https://hub.example.test/.well-known/monoid-hub-identity") {
        if (hubIdentityUnavailable) return { status: 503, body: '{"error":"unavailable"}' };
        return { status: 200, body: hubIdentityPayload(publishedHubKeys) };
      }
      return { status: 404, body: '{"error":"not_found"}' };
    },
    l4es: {
      origins: first + "," + custom,
      respond: (request) => {
        const sent = request.headers.authorization;
        calls.push({ url: request.url, method: request.method, token: sent, body: new TextDecoder().decode(request.body) });
        const result = request.url.endsWith("/whoami")
          ? request.url.startsWith(custom) && sent === `Bearer ${token}`
            ? { status: 302, headers: { location: first + "/v1/wake/whoami" } }
            : sent === `Bearer ${request.url.startsWith(custom) ? replacement : token}`
              ? { status: 200, body: JSON.stringify({ workspace_id: request.url.startsWith(custom) ? 22 : 21, workspace_name: "Example Compute" }) }
              : { status: 401 }
          : wakeAnswer;
        return { ...result, headers: { "content-type": "application/json", ...("headers" in result ? result.headers : {}) } };
      },
    },
  });
  t.after(() => h.close());
  const aliceTokens = await h.login("alice");
  const owner = h.as(aliceTokens);
  const admin = h.as(aliceTokens, "admin");
  const bobTokens = await h.login("bob");
  const member = h.as(bobTokens);
  const ws = (await (await owner("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string }).id;
  const root = `/v1/workspaces/${ws}`;
  const path = root + "/l4es";
  const enrollment = await (await owner("POST", root + "/enrollments", { name: "Station" })).json() as { token: string };
  const station = await enrollStation(h, enrollment.token);
  assert.equal((await owner("POST", root + "/members", { emails: ["bob@example.test"], role: "member" })).status, 200);
  assert.equal((await admin("POST", "/v1/admin/hub/rotate-wake-token")).status, 404);
  assert.equal((await admin("POST", "/v1/admin/hub/rotate-report-token")).status, 404);
  const config = await (await admin("GET", "/v1/admin/hub")).json() as import("../src/types.ts").AdminHubConfig;
  assert.equal(config.cloud_url, h.origin);
  assert.ok(!("wake_token" in config));
  assert.ok(!("wake_url" in config));
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "all", url: "wss://hub.example.test/" })).status, 200);

  const wake = (
    target?: string,
    options: { key?: ReturnType<typeof makeHubIdentityKey>; credential?: string; stationId?: string; overrides?: Partial<Parameters<typeof signHubServiceJwt>[1]> } = {},
  ) => {
    const body = JSON.stringify({ workspace: ws, station: options.stationId ?? station.id, target });
    const credential = options.credential ?? signHubServiceJwt(options.key ?? hubKey1, {
      aud: h.origin,
      htm: "POST",
      htu: "/v1/hub/wake",
      body,
      now: h.now(),
      ...options.overrides,
    });
    return h.fetch("/v1/hub/wake", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body,
    });
  };
  const failure = async (r: Awaited<ReturnType<typeof wake>>, status: number, code: string) => {
    assert.equal(r.status, status);
    assert.equal((await r.json() as { code: string }).code, code);
  };
  // Token scoped for /v1/hub/load, wrong aud, unknown key, or oversized body are rejected.
  await failure(await wake("21:34", { overrides: { htu: "/v1/hub/load" } }), 401, "unauthorized");
  await failure(await wake("21:34", { overrides: { aud: "https://wrong.example.test" } }), 401, "unauthorized");
  await failure(await wake("21:34", { key: hubKey2 }), 401, "unauthorized");
  const oversized = "x".repeat(5000);
  await failure(
    await h.fetch("/v1/hub/wake", {
      method: "POST",
      headers: { authorization: `Bearer ${signHubServiceJwt(hubKey1, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body: oversized, now: h.now() })}`, "content-type": "application/json" },
      body: oversized,
    }),
    413,
    "body_too_large",
  );
  // Atomic jti replay protection: identical jti is rejected on second wake attempt.
  const replayJti = "wake-replay-jti-1";
  await failure(await wake("21:34", { overrides: { jti: replayJti } }), 404, "l4es_not_bound");
  await failure(await wake("21:34", { overrides: { jti: replayJti } }), 401, "unauthorized");

  await failure(await wake("21:34", { stationId: "a".repeat(64) }), 403, "station_not_member");
  await failure(await wake("21:34"), 404, "l4es_not_bound");
  assert.deepEqual(await (await owner("GET", path)).json(), { l4es: null });
  assert.equal((await member("GET", path)).status, 403);
  assert.equal((await member("DELETE", path)).status, 403);
  assert.equal((await member("PUT", path, { wake_token: token })).status, 403);
  assert.equal((await owner("PUT", path, { url: "https://127.0.0.1", wake_token: token })).status, 400);
  assert.equal((await owner("PUT", path, { url: "https://wrong.example.test", wake_token: token })).status, 400);
  assert.equal(calls.length, 0);

  assert.equal((await owner("PUT", path, { wake_token: "invalid" })).status, 403);
  assert.deepEqual(await (await owner("GET", path)).json(), { l4es: null });
  const bound = await owner("PUT", path, { url: first + "/some/path?ignored=1", wake_token: token });
  assert.equal(bound.status, 200);
  const summary = { url: first, org_id: 21, org_name: "Example Compute", token_prefix: token.slice(0, 14), updated_at: h.now() };
  assert.deepEqual(await bound.json(), { l4es: summary });
  assert.deepEqual(await (await owner("GET", root)).json().then((j) => (j as { l4es: unknown }).l4es), summary);
  assert.ok(!("l4es" in (await (await member("GET", root)).json() as object)));

  const checked = calls.length;
  assert.equal((await owner("PUT", path, { url: custom })).status, 400);
  await failure(await wake("22:34"), 403, "l4es_org_mismatch");
  await failure(await wake(), 400, "no_wake_handle");
  await failure(await wake("21:0"), 400, "bad_wake_handle");
  await failure(await wake("34"), 400, "bad_wake_handle");
  assert.equal(calls.length, checked);
  assert.equal((await owner("PUT", path, { url: custom, wake_token: token })).status, 502);
  assert.equal(calls.length, checked + 1, "the whoami redirect was not followed");
  assert.deepEqual(await (await owner("GET", path)).json(), { l4es: summary });
  assert.equal((await owner("PUT", path, { url: custom, wake_token: replacement })).status, 200);
  assert.equal(calls.at(-1)?.token, `Bearer ${replacement}`);
  const rebound = calls.length;
  await failure(await wake("21:34"), 403, "l4es_org_mismatch");
  await failure(await wake("34"), 400, "bad_wake_handle");
  assert.equal(calls.length, rebound);

  for (const [status, target, body] of [
    [202, "22:34", { status: "retry", code: "starting", retry_after_ms: 1000 }],
    [402, "22:34", { status: "failed", code: "billing_required" }],
    [404, "22:34", { status: "failed", code: "sandbox_not_found" }],
  ] as const) {
    wakeAnswer = { status, body: JSON.stringify(body) };
    const response = await wake(target);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
    assert.deepEqual(calls.at(-1), { url: custom + "/v1/wake", method: "POST", token: `Bearer ${replacement}`, body: '{"sandbox_id":34,"wait_ms":5000}' });
  }
  wakeAnswer = { status: 200, body: JSON.stringify({ status: "started", padding: "x".repeat(16384) }) };
  await failure(await wake("22:34"), 502, "upstream_error");
  wakeAnswer = { status: 302, body: "{}" };
  await failure(await wake("22:34"), 502, "upstream_error");

  // Hub key rotation: discovery outage returns retryable 503 (never terminal 401), including
  // subsequent wakes within the 10 s refresh cooldown; once healthy, new key succeeds.
  publishedHubKeys = [hubKey2];
  hubIdentityUnavailable = true;
  const nowRot1 = (await (await h.fetch("/__test/later", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seconds: 11 }),
  })).json() as { now: number }).now;
  await failure(await wake("22:34", { key: hubKey2, overrides: { now: nowRot1 } }), 503, "hub_identity_unavailable");
  // Second wake 2 s later (still inside 10 s cooldown while old key cache is fresh) MUST still return 503, not 401!
  const nowCooldown = (await (await h.fetch("/__test/later", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seconds: 2 }),
  })).json() as { now: number }).now;
  await failure(await wake("22:34", { key: hubKey2, overrides: { now: nowCooldown } }), 503, "hub_identity_unavailable");
  hubIdentityUnavailable = false;
  const nowRot2 = (await (await h.fetch("/__test/later", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seconds: 11 }),
  })).json() as { now: number }).now;
  wakeAnswer = { status: 202, body: JSON.stringify({ status: "retry", code: "starting", retry_after_ms: 1000 }) };
  assert.equal((await wake("22:34", { key: hubKey2, overrides: { now: nowRot2 } })).status, 202);
  await failure(await wake("22:34", { key: hubKey1, overrides: { now: nowRot2 } }), 401, "unauthorized");

  // Mode "off" disables station wakes while keeping Hub identity verification intact.
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "off" })).status, 200);
  await failure(await wake("22:34", { key: hubKey2, overrides: { now: nowRot2 } }), 403, "station_not_member");
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "all" })).status, 200);

  assert.deepEqual(await (await owner("DELETE", path)).json(), { l4es: null });
  await failure(await wake("22:34", { key: hubKey2, overrides: { now: nowRot2 } }), 404, "l4es_not_bound");
  assert.ok(!("l4es" in (await (await owner("GET", root)).json() as object)));
});
