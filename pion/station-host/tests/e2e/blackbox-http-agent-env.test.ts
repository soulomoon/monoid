// Black-box HTTP member-door parity tests (Batch 9A): PUT /agent-env
// (corresponds to station/test/agent-env.test.ts: manager-only RBAC 403 for member/viewer,
// `{ env }` patch with secret masking + null deletion + omission preservation, `{ text }`
// .env parser with masked secret retention + line-numbered 400 errors + empty text clearing
// agentEnv from config.json, invalid variable names/types/newlines 400, and overview projection)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { makeCa, makeLeaf, pem } from "../../../../station/src/secret-run/x509.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: PUT /agent-env enforces manager RBAC, secret masking, .env parsing, validation & config persistence", { skip, timeout: 60000 }, async () => {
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

    // 1. RBAC: member and viewer are refused 403; config.json unchanged.
    assert.equal((await ask(member, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://p:1" } })).status, 403);
    assert.equal((await ask(viewer, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://p:1" } })).status, 403);
    assert.equal(readJson(join(a.data, "config.json"))?.agentEnv, undefined);

    // 2. Patch `{ env }` sets variables, masks secrets in response, stores raw in config.json.
    const set = await ask(owner, "PUT", "/agent-env", {
      env: { HTTPS_PROXY: "http://user:secret-password@proxy.corp:3128", API_TOKEN: "tok-1234567890", NO_PROXY: "corp.example" },
    });
    assert.equal(set.status, 200, set.text);
    assert.deepEqual(set.json?.env, [
      { key: "API_TOKEN", value: "tok-1…7890", secret: true },
      { key: "HTTPS_PROXY", value: "http:…3128", secret: true },
      { key: "NO_PROXY", value: "corp.example", secret: false },
    ]);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, {
      API_TOKEN: "tok-1234567890",
      HTTPS_PROXY: "http://user:secret-password@proxy.corp:3128",
      NO_PROXY: "corp.example",
    });

    // Overview reflects masked agentEnv.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.deepEqual(ov.json?.agentEnv, set.json?.env);

    // 3. Omitted keys stay; null removes a key; removing all deletes agentEnv from config.json.
    const delOne = await ask(owner, "PUT", "/agent-env", { env: { API_TOKEN: null } });
    assert.equal(delOne.status, 200, delOne.text);
    assert.deepEqual(Object.keys(readJson(join(a.data, "config.json"))?.agentEnv ?? {}).sort(), ["HTTPS_PROXY", "NO_PROXY"]);

    const delAll = await ask(owner, "PUT", "/agent-env", { env: { HTTPS_PROXY: null, NO_PROXY: null } });
    assert.equal(delAll.status, 200, delAll.text);
    assert.deepEqual(delAll.json?.env, []);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);

    // 4. `{ text }` .env parsing: keeps masked secret verbatim, drops omitted keys, reports bad line 400.
    const seed = await ask(owner, "PUT", "/agent-env", { env: { API_TOKEN: "tok-1234567890", HTTPS_PROXY: "http://p:1" } });
    assert.equal(seed.status, 200, seed.text);
    const written = await ask(owner, "PUT", "/agent-env", { text: "# comment\nAPI_TOKEN=tok-1…7890\nNO_PROXY=x\n" });
    assert.equal(written.status, 200, written.text);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, { API_TOKEN: "tok-1234567890", NO_PROXY: "x" });

    const badLine = await ask(owner, "PUT", "/agent-env", { text: "NO_PROXY=y\nnot a pair" });
    assert.equal(badLine.status, 400, badLine.text);
    assert.match(String(badLine.json?.error ?? ""), /Line 2/);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, { API_TOKEN: "tok-1234567890", NO_PROXY: "x" });

    // Empty text clears all variables.
    const cleared = await ask(owner, "PUT", "/agent-env", { text: "" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);

    // 5. Validation errors: bad JSON, bad name, non-string value, multiline value -> 400.
    assert.equal((await ask(owner, "PUT", "/agent-env", "{bad")).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { "BAD NAME": "x" } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: 1 } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: "a\nb" } })).status, 400);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // blackbox HTTP: agentEnv HTTPS_PROXY routes profile requests through CONNECT proxy with auth, bypassing loopback & NO_PROXY
  {
    const ca = makeCa(Date.now(), "test ca");
    const leaf = makeLeaf(ca, "test ca", "api.example.test", Date.now());
    const caFile = join(fresh("proxy-ca"), "ca.pem");
    writeFileSync(caFile, pem(ca.cert));

    const seenRequests: { method: string; url: string; auth: string }[] = [];
    const resetIso = new Date(Date.now() + 3_600_000).toISOString();
    const httpsService = https.createServer(
      { key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) },
      (req, res) => {
        const url = req.url ?? "";
        const auth = String(req.headers.authorization ?? "");
        seenRequests.push({ method: req.method ?? "GET", url, auth });
        if (url === "/v1/oauth/token") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "proxied-fresh-tok", refresh_token: "proxied-fresh-ref", expires_in: 7200 }));
          return;
        }
        if (url.startsWith("/api/oauth/usage")) {
          if (auth === "Bearer proxied-old-tok") {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { type: "authentication_error", message: "expired" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ five_hour: { utilization: 15, resets_at: resetIso } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "proxied-model-1" }] }));
      },
    );
    await new Promise<void>((r) => httpsService.listen(0, "127.0.0.1", r));
    const servicePort = (httpsService.address() as net.AddressInfo).port;

    const silentLoopback = net.createServer((c) => c.destroy());
    await new Promise<void>((r) => silentLoopback.listen(0, "127.0.0.1", r));
    const silentPort = (silentLoopback.address() as net.AddressInfo).port;

    const proxyAsked: { to: string; auth: string | undefined }[] = [];
    const proxyServer = http.createServer((_q, r) => r.end());
    proxyServer.on("connect", (q, socket: net.Socket, head: Buffer) => {
      proxyAsked.push({ to: q.url ?? "", auth: q.headers["proxy-authorization"] });
      const upstream = net.connect(servicePort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    // Trap process-level proxy: MUST NEVER be hit when agentEnv sets HTTPS_PROXY + NO_PROXY (ExplicitDirect).
    const trapProxyAsked: string[] = [];
    const trapProxy = http.createServer((_q, r) => r.end());
    trapProxy.on("connect", (q, socket: net.Socket) => {
      trapProxyAsked.push(q.url ?? "");
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((r) => trapProxy.listen(0, "127.0.0.1", r));
    const trapProxyPort = (trapProxy.address() as net.AddressInfo).port;

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [
        {
          id: "proxied-https",
          name: "Proxied",
          home: "homes/proxied-https",
          access: { kind: "api-provider", provider: "custom", key: "proxy-test-key", endpoint: "https://api.example.test/v1", protocol: "chat_completions" },
        },
        {
          id: "loopback-https",
          name: "Loopback",
          home: "homes/loopback-https",
          access: { kind: "api-provider", provider: "custom", key: "loop-key", endpoint: `https://127.0.0.1:${silentPort}/v1`, protocol: "chat_completions" },
        },
        {
          id: "proxied-claude",
          name: "Proxied Claude",
          runtime: "claude",
          home: "homes/proxied-claude",
          access: { kind: "subscription" },
        },
      ],
    });
    mkdirSync(join(a.data, "homes/proxied-claude"), { recursive: true });
    writeFileSync(
      join(a.data, "homes/proxied-claude/.credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "proxied-old-tok",
          refreshToken: "proxied-old-ref",
          expiresAt: Date.now() + 3_600_000,
          scopes: ["user:inference", "user:profile"],
        },
      }),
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
      SSL_CERT_FILE: caFile,
      HTTPS_PROXY: `http://127.0.0.1:${trapProxyPort}`,
      STILLFAIL_ANTHROPIC_API: "https://api.example.test",
      STILLFAIL_CLAUDE_TOKEN_URL: "https://api.example.test/v1/oauth/token",
    };
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

    const station = await launch(a.data, a.app, env);
    const eps = [await bound()];
    try {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const at = `127.0.0.1:${port}`;
      const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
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

      // Configure uppercase HTTPS_PROXY (taking precedence over lowercase https_proxy pointing to trapProxy) via PUT /agent-env.
      const setProxy = await ask("PUT", "/agent-env", {
        env: {
          HTTPS_PROXY: `http://user:pw@127.0.0.1:${proxyPort}`,
          https_proxy: `http://127.0.0.1:${trapProxyPort}`,
        },
      });
      assert.equal(setProxy.status, 200, setProxy.text);

      // 1. HTTPS profile check routes through uppercase HTTPS_PROXY with Proxy-Authorization and returns models.
      const chk = await ask("POST", "/profiles/proxied-https/check", {});
      assert.equal(chk.status, 200, chk.text);
      assert.equal(chk.json?.check?.state ?? chk.json?.state, "ok", chk.text);
      const models = chk.json?.check?.models ?? chk.json?.models ?? [];
      assert.ok(models.includes("proxied-model-1"), chk.text);
      assert.ok(proxyAsked.length >= 1, `expected CONNECT request to proxy, got ${JSON.stringify(proxyAsked)}`);
      assert.equal(proxyAsked[0]!.to, "api.example.test:443");
      assert.equal(proxyAsked[0]!.auth, `Basic ${Buffer.from("user:pw").toString("base64")}`);
      assert.ok(seenRequests.some((r) => r.url === "/v1/models" && r.auth === "Bearer proxy-test-key"));
      assert.deepEqual(trapProxyAsked.filter((u) => u.startsWith("api.example.test") || u.startsWith("127.0.0.1")), [], "uppercase HTTPS_PROXY must win over lowercase https_proxy and process HTTPS_PROXY");

      // 2. Claude OAuth quota + 401 token refresh ALSO route through agentEnv's HTTPS_PROXY.
      const qRes = await ask("POST", "/profiles/proxied-claude/quota", {});
      assert.equal(qRes.status, 200, qRes.text);
      assert.equal(qRes.json?.quota?.state ?? qRes.json?.state, "ok", qRes.text);
      assert.ok(seenRequests.some((r) => r.method === "POST" && r.url === "/v1/oauth/token"), "OAuth renewal must route through agentEnv proxy");
      assert.ok(seenRequests.some((r) => r.url.startsWith("/api/oauth/usage") && r.auth === "Bearer proxied-fresh-tok"), "Claude quota must route through agentEnv proxy");
      assert.deepEqual(trapProxyAsked.filter((u) => u.startsWith("api.example.test") || u.startsWith("127.0.0.1")), [], "quota & OAuth renewal must not hit process trap proxy");

      // 3. Loopback target uses ExplicitDirect: hits NEITHER agentProxy NOR process trapProxy.
      const countBeforeLoopback = proxyAsked.length;
      const loopChk = await ask("POST", "/profiles/loopback-https/check", {});
      assert.equal(loopChk.status, 200, loopChk.text);
      assert.equal(proxyAsked.length, countBeforeLoopback, "127.0.0.1 must bypass agentEnv HTTPS_PROXY");
      assert.deepEqual(trapProxyAsked.filter((u) => u.startsWith("api.example.test") || u.startsWith("127.0.0.1")), [], "127.0.0.1 ExplicitDirect must NOT fall back to process HTTPS_PROXY");

      // 4. NO_PROXY matching api.example.test:443 uses ExplicitDirect: hits NEITHER agentProxy NOR process trapProxy.
      const setNoProxy = await ask("PUT", "/agent-env", { env: { NO_PROXY: "api.example.test:443" } });
      assert.equal(setNoProxy.status, 200, setNoProxy.text);
      const countBeforeNoProxy = proxyAsked.length;
      await ask("POST", "/profiles/proxied-https/check", {});
      assert.equal(proxyAsked.length, countBeforeNoProxy, "NO_PROXY host:port must bypass agentEnv HTTPS_PROXY");
      assert.deepEqual(trapProxyAsked.filter((u) => u.startsWith("api.example.test") || u.startsWith("127.0.0.1")), [], "NO_PROXY ExplicitDirect must NOT fall back to process HTTPS_PROXY");
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      proxyServer.closeAllConnections();
      trapProxy.closeAllConnections();
      httpsService.closeAllConnections();
      await new Promise<void>((r) => proxyServer.close(() => r()));
      await new Promise<void>((r) => trapProxy.close(() => r()));
      await new Promise<void>((r) => httpsService.close(() => r()));
      await new Promise<void>((r) => silentLoopback.close(() => r()));
    }
  }
});
