// Black-box HTTP member-door parity tests (Batch 9A): PUT /agent-env
// (corresponds to station/test/agent-env.test.ts: manager-only RBAC 403 for member/viewer,
// `{ env }` patch with secret masking + null deletion + omission preservation, `{ text }`
// .env parser with masked secret retention + line-numbered 400 errors + empty text clearing
// agentEnv from config.json, invalid variable names/types/newlines 400, and overview projection)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { makeCa, makeLeaf, pem } from "../../../../station/src/secret-run/x509.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, http as local, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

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

    // The owner's events: each change of the variables told as the overview (`changed`), the masked view in it.
    const events = await owner.conn.openBi();
    await writeLine(events, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
    await events.finish();
    const eventsReader = new LineReader(events);
    assert.equal((await eventsReader.line()).status, 200);
    let told = "";
    void (async () => { for (;;) { const c = await eventsReader.chunk().catch(() => null); if (c === null) return; told += c.toString("utf8"); } })();
    const overviewsSaying = (needle: string) => told.split("\n\n").filter((b) => /^event: overview$/m.test(b) && b.includes(needle)).length;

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

    // Overview reflects masked agentEnv, and the members were told it.
    const ov = await ask(owner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.deepEqual(ov.json?.agentEnv, set.json?.env);
    await given("the overview told with the new variables", () => overviewsSaying("tok-1…7890") > 0, station.err);
    assert.equal(overviewsSaying("secret-password"), 0, "a secret's value is never told");

    // 3. Omitted keys stay; null removes a key; removing all deletes agentEnv from config.json.
    const delOne = await ask(owner, "PUT", "/agent-env", { env: { API_TOKEN: null } });
    assert.equal(delOne.status, 200, delOne.text);
    await given("the overview told without the removed one", () => told.split("\n\n").some((b) => /^event: overview$/m.test(b) && b.includes("corp.example") && !b.includes("tok-1…7890")), station.err);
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

    // 4b. The variables as written (agent-env.ts parseEnvText): comments, blanks, `export`, spaces round `=`, quotes and
    //     CRLF; the last of a name kept; an empty value kept; a masked value of what was not a secret taken as written.
    const parsed = await ask(owner, "PUT", "/agent-env", { text: ["# comment", "", "export HTTPS_PROXY = 'http://127.0.0.1:7890'", "NO_PROXY=a,b", "NO_PROXY=c", "EMPTY=", "PLAIN=abcde…7890"].join("\r\n") });
    assert.equal(parsed.status, 200, parsed.text);
    assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "c", EMPTY: "", PLAIN: "abcde…7890" });
    // The first line wrong said, nothing changed: not a pair, a name not a variable's, too long, too many.
    const before = readJson(join(a.data, "config.json"))?.agentEnv;
    const refused = async (text: string, error: RegExp) => {
      const r = await ask(owner, "PUT", "/agent-env", { text });
      assert.equal(r.status, 400, r.text);
      assert.match(String(r.json?.error ?? ""), error, r.text);
      assert.deepEqual(readJson(join(a.data, "config.json"))?.agentEnv, before);
    };
    await refused("A=1\nhttp_proxy http://x", /^Line 2 isn't in the form NAME=value$/);
    await refused("=x", /^Line 1 isn't in the form NAME=value$/);
    await refused("1A=x", /^Line 1: 1A isn't a valid variable name$/);
    await refused(`A=${"x".repeat(4097)}`, /^Line 1: the value is too long \(at most 4096 characters\)$/);
    await refused(Array.from({ length: 65 }, (_, i) => `V${i}=1`).join("\n"), /^Too many variables \(at most 64\)$/);
    assert.equal((await ask(owner, "PUT", "/agent-env", { text: "" })).status, 200);

    // 5. Validation errors: bad JSON, bad name, non-string value, multiline value -> 400.
    assert.equal((await ask(owner, "PUT", "/agent-env", "{bad")).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { "BAD NAME": "x" } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: 1 } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: { A: "a\nb" } })).status, 400);
    // Variables are a map: a list of names is refused, as a name no shell takes is.
    assert.equal((await ask(owner, "PUT", "/agent-env", { env: ["HTTPS_PROXY"] })).status, 400);
    const dashed = await ask(owner, "PUT", "/agent-env", { env: { "A-B": "x" } });
    assert.equal(dashed.status, 400, dashed.text);
    assert.match(String(dashed.json?.error ?? ""), /invalid environment variable name A-B/, dashed.text);
    assert.equal("agentEnv" in (readJson(join(a.data, "config.json")) ?? {}), false);
    await events.reset(0).catch(() => {});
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

/// A station whose agents' runtime and jobs say their environment: `agentEnv` in its config, `own` its own environment.
async function envStation(agentEnv: Record<string, unknown> | undefined, own: Record<string, string>) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    ...(agentEnv === undefined ? {} : { agentEnv }),
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys };
  const p = await plane(() => membership);
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const path = binOf("a-reply");
  // (the runtime says its environment as it starts, then goes on as the fake Claude Code)
  renameSync(join(path, "claude"), join(path, "claude-fake"));
  writeFileSync(join(path, "claude"), `#!/bin/sh\n/usr/bin/env > "$FAKE_OUT/runtime-env-$$"\nexec "$(dirname "$0")/claude-fake" "$@"\n`);
  chmodSync(join(path, "claude"), 0o755);
  const station = await launch(a.data, a.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...own });
  // (a station whose own environment names the launcher's front socket reaches the mesh through that front alone,
  // which the test has none of: its owner asks at the local admin door instead)
  const meshless = own.STILLFAIL_MESH_FRONT !== undefined;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  let owner: Awaited<ReturnType<typeof openAdminConn>> | null = null;
  if (!meshless) {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  }
  const ask = async (method: string, path: string, body?: unknown) => {
    if (owner === null) return local(station.door, `/admin-api${path}`, { method, body });
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Env" });
  assert.equal(made.status, 200, made.text);
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
  db.close();
  const parse = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  let jobs = 0;
  /// The environment of a job the chat's agent starts now.
  const jobEnv = async () => {
    const file = join(out, `job-env-${++jobs}`);
    const res = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_start", arguments: { name: `env-${jobs}`, command: `/usr/bin/env > ${file}.part && mv ${file}.part ${file}` } } }),
    });
    const json: any = await res.json();
    assert.ok(!json.error && json.result?.isError !== true, JSON.stringify(json));
    return parse(await given(`job ${jobs}'s environment`, () => (existsSync(file) ? readFileSync(file, "utf8") : null), station.err));
  };
  /// The environment a new process of the chat's runtime started with as a message reached it (not a probe of the
  /// runtime's version: the chat's own process, run in its workspace).
  const sessionRuns = () => readdirSync(out).filter((n) => n.startsWith("runtime-env-"))
    .filter((n) => readFileSync(join(out, n), "utf8").includes(`PWD=${a.data}/sessions/`));
  let said = 0;
  const turns = () => {
    const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      return { ...(d.prepare("SELECT COUNT(*) AS n, COUNT(ended_at) AS ended FROM turns WHERE session_key = ?").get(made.json.key) as { n: number; ended: number }) };
    } finally {
      d.close();
    }
  };
  const runtimeEnv = async () => {
    // (the turn before over, so this message starts a turn of its own rather than going into that one)
    await given("the turn before ended", () => { const t = turns(); return t.n === t.ended && t.ended >= said; }, station.err);
    const before = new Set(sessionRuns());
    assert.equal((await ask("POST", `/threads/${made.json.thread.id}/messages`, { text: `hi ${++said}` })).status, 200);
    const fresh = await given("a new runtime process's environment", () => sessionRuns().find((n) => !before.has(n)), station.err);
    return parse(await given("written whole", () => { const t = readFileSync(join(out, fresh), "utf8"); return t.includes("\nPATH=") || t.startsWith("PATH=") ? t : null; }, station.err));
  };
  /// How many new processes of the chat's runtime a message's turn started, its end the fence.
  const startedBy = async () => {
    await given("the turn before ended", () => { const t = turns(); return t.n === t.ended && t.ended >= said; }, station.err);
    const before = sessionRuns().length;
    assert.equal((await ask("POST", `/threads/${made.json.thread.id}/messages`, { text: `hi ${++said}` })).status, 200);
    await given("this message's turn ended", () => { const t = turns(); return t.n === t.ended && t.ended >= said; }, station.err);
    return sessionRuns().length - before;
  };
  const close = async () => {
    await ep.close();
    await station.stop();
  };
  return { a, ask, jobEnv, runtimeEnv, startedBy, close };
}

test("blackbox: the runtime gets its variables over the station's own environment, scrubbed as before, read again at each start", { skip, timeout: 120000 }, async () => {
  const s = await envStation(
    // (read leniently: what is not a variable is left out)
    { AGENT_ENV_TEST_BOTH: "set", HTTPS_PROXY: "http://127.0.0.1:7890", ANTHROPIC_API_KEY: "sk-ant-not-for-runtimes", STILLFAIL_MESH_FRONT: "/elsewhere/front.sock", OK_LENIENT: "1", "NO WAY": "2", N_NUMBER: 3 },
    { AGENT_ENV_TEST_OWN: "own", AGENT_ENV_TEST_BOTH: "station's" },
  );
  try {
    const runtime = await s.runtimeEnv();
    assert.equal(runtime.OK_LENIENT, "1");
    assert.equal(runtime.N_NUMBER, undefined);
    assert.equal(runtime["NO WAY"], undefined);
    assert.equal(runtime.AGENT_ENV_TEST_OWN, "own");
    assert.equal(runtime.AGENT_ENV_TEST_BOTH, "set");
    assert.equal(runtime.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.match(runtime.NO_PROXY ?? "", /(^|,)127\.0\.0\.1(,|$)/);
    assert.match(runtime.no_proxy ?? "", /(^|,)127\.0\.0\.1(,|$)/);
    // A variable that would sign a runtime in as something other than its profile stays out: the profile's own key.
    assert.equal(runtime.ANTHROPIC_API_KEY, "sk-ant-fixture-key");
    // The launcher's front socket is never given to what the station starts.
    assert.equal(runtime.STILLFAIL_MESH_FRONT, undefined);
    // Read again at each start: removed, it is gone from the next.
    assert.equal((await s.ask("PUT", "/agent-env", { env: { AGENT_ENV_TEST_BOTH: null, HTTPS_PROXY: null, ANTHROPIC_API_KEY: null, STILLFAIL_MESH_FRONT: null } })).status, 200);
    const next = await s.runtimeEnv();
    assert.equal(next.AGENT_ENV_TEST_BOTH, "station's");
    assert.equal(next.HTTPS_PROXY, undefined);
    assert.equal(next.NO_PROXY, undefined, "no proxy: no NO_PROXY of the station's making");
    assert.equal(next.AGENT_ENV_TEST_OWN, "own");
    // The same variables again change nothing: the chat's process goes on (its next turn starts none), told nothing.
    assert.equal(await s.startedBy(), 0, "a turn with nothing changed goes on in the same process");
    const same = await s.ask("PUT", "/agent-env", { env: { OK_LENIENT: "1" } });
    assert.equal(same.status, 200, same.text);
    assert.equal(await s.startedBy(), 0, "the same variables written again restart nothing");
    // A change does: the next turn's process is a new one.
    assert.equal((await s.ask("PUT", "/agent-env", { env: { OK_LENIENT: "2" } })).status, 200);
    assert.equal(await s.startedBy(), 1, "a change restarts the chat's process once");
  } finally {
    await s.close();
  }
});

test("blackbox: with a proxy, this machine is left out of it in both cases of NO_PROXY, beside what they name", { skip, timeout: 120000 }, async () => {
  const s = await envStation({ https_proxy: "http://p:1", no_proxy: "corp.example,localhost" }, {});
  try {
    const named = await s.runtimeEnv();
    assert.equal(named.https_proxy, "http://p:1");
    assert.equal(named.NO_PROXY, "corp.example,localhost,127.0.0.1,::1");
    assert.equal(named.no_proxy, "corp.example,localhost,127.0.0.1,::1");
    assert.equal((await s.ask("PUT", "/agent-env", { text: "ALL_PROXY=socks5://p:1\nNO_PROXY=*" })).status, 200);
    const all = await s.runtimeEnv();
    assert.equal(all.ALL_PROXY, "socks5://p:1");
    assert.equal(all.NO_PROXY, "*");
    assert.equal(all.https_proxy, undefined, "the old one gone");
    assert.equal((await s.ask("PUT", "/agent-env", { text: "HTTPS_PROXY=http://p:1" })).status, 200);
    const upper = await s.runtimeEnv();
    assert.equal(upper.NO_PROXY, "localhost,127.0.0.1,::1");
    assert.equal(upper.no_proxy, "localhost,127.0.0.1,::1");
  } finally {
    await s.close();
  }
});

// ops/agent-env.ts `startEnv` is what jobs/jobs.ts starts a job with (and logins, clones, managed MCP servers): the
// variables over the station's own, read at each start, this machine kept out of a proxy.
test("blackbox: a job the agent starts gets the variables too, this machine kept out of the proxy", { skip, timeout: 120000 }, async () => {
  const s = await envStation(
    { AGENT_ENV_TEST_BOTH: "set", HTTPS_PROXY: "http://127.0.0.1:7890", no_proxy: "corp.example", OPENAI_API_KEY: "sk-for-jobs", STILLFAIL_MESH_FRONT: "/elsewhere/front.sock" },
    { AGENT_ENV_TEST_OWN: "own", AGENT_ENV_TEST_BOTH: "station's" },
  );
  try {
    const job = await s.jobEnv();
    assert.equal(job.AGENT_ENV_TEST_OWN, "own");
    assert.equal(job.AGENT_ENV_TEST_BOTH, "set");
    assert.equal(job.HTTPS_PROXY, "http://127.0.0.1:7890");
    // (what starts for the station keeps what a runtime would not be given)
    assert.equal(job.OPENAI_API_KEY, "sk-for-jobs");
    assert.equal(job.NO_PROXY, "corp.example,localhost,127.0.0.1,::1");
    assert.equal(job.no_proxy, "corp.example,localhost,127.0.0.1,::1");
    assert.equal(job.STILLFAIL_MESH_FRONT, undefined, "the launcher's front socket is never given");
    // The job's own variables stay its own, its PATH led by the jobs' bin.
    assert.match(job.STILLFAIL_JOB_ID ?? "", /^job_/);
    assert.match(job.PATH ?? "", new RegExp(`^${s.a.data.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/jobs/bin:`));
    // Read again at each start: removed, the next job has the station's own again.
    assert.equal((await s.ask("PUT", "/agent-env", { env: { AGENT_ENV_TEST_BOTH: null, HTTPS_PROXY: null, no_proxy: null } })).status, 200);
    const next = await s.jobEnv();
    assert.equal(next.AGENT_ENV_TEST_BOTH, "station's");
    assert.equal(next.HTTPS_PROXY, undefined);
    assert.equal(next.NO_PROXY, undefined);
  } finally {
    await s.close();
  }
});

// The station's own environment names the launcher's front socket (the station reads it to reach the mesh): neither its
// agents' runtime nor a job they start is given it, whether or not agentEnv names one too.
test("blackbox: the launcher's front socket in the station's own environment is never given to what it starts", { skip, timeout: 120000 }, async () => {
  const s = await envStation({ STILLFAIL_MESH_FRONT: "/elsewhere/front.sock", AGENT_ENV_TEST_BOTH: "set" }, { STILLFAIL_MESH_FRONT: "/data/run/front.sock", AGENT_ENV_TEST_OWN: "own" });
  try {
    const runtime = await s.runtimeEnv();
    assert.equal(runtime.AGENT_ENV_TEST_OWN, "own");
    assert.equal(runtime.AGENT_ENV_TEST_BOTH, "set");
    assert.equal(runtime.STILLFAIL_MESH_FRONT, undefined);
    const job = await s.jobEnv();
    assert.equal(job.AGENT_ENV_TEST_OWN, "own");
    assert.equal(job.AGENT_ENV_TEST_BOTH, "set");
    assert.equal(job.STILLFAIL_MESH_FRONT, undefined);
  } finally {
    await s.close();
  }
});

// ops/agent-env.ts `profileFetch` is what the station's own requests go out by (a keyed account's title completion, a
// managed MCP server's exchanges): through the proxy agentEnv names, each answer read as fetch reads it. The services
// are named hosts no resolver knows, reached only through the proxy's tunnels; the environment's own proxy is a trap.
test("blackbox: the station's own requests through agentEnv's proxy read each answer as fetch's: its status, headers and body", { skip, timeout: 120000 }, async () => {
  const ca = makeCa(Date.now(), "test ca");
  const caFile = join(fresh("proxy-ca"), "ca.pem");
  writeFileSync(caFile, pem(ca.cert));
  const tls = (host: string) => { const leaf = makeLeaf(ca, "test ca", host, Date.now()); return { key: leaf.key.export({ format: "pem", type: "pkcs8" }), cert: pem(leaf.cert) }; };
  const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));
  const readBody = (q: http.IncomingMessage) => new Promise<string>((r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => r(b)); });

  // A managed MCP server (streamable HTTP): its session's id in a header, an answer as an event stream, another 201
  // with its own header, a notification answered 204 with no body.
  const mcpSeen: { method: string; sid: string | undefined }[] = [];
  const mcp = https.createServer(tls("mcp.example.test"), async (q, r) => {
    const msg = JSON.parse((await readBody(q)) || "{}");
    mcpSeen.push({ method: msg.method, sid: q.headers["mcp-session-id"] as string | undefined });
    if (msg.method === "initialize") {
      r.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sid-proxied" });
      r.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "proxied", version: "1" } } })}\n\n`);
    } else if (msg.id === undefined) {
      r.writeHead(204);
      r.end();
    } else if (msg.method === "tools/list") {
      r.writeHead(201, { "content-type": "application/json", "x-one": "1" });
      r.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] } }));
    } else {
      r.writeHead(200, { "content-type": "application/json" });
      r.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `echoed ${JSON.stringify(msg.params?.arguments ?? {})}` }] } }));
    }
  });
  // A keyed account's chat completions: 201 with its title, or 204 with no body.
  let titleAnswer: "created" | "empty" = "created";
  const api = https.createServer(tls("api.example.test"), async (q, r) => {
    await readBody(q);
    if (titleAnswer === "empty") { r.writeHead(204); r.end(); return; }
    r.writeHead(201, { "content-type": "application/json", "x-one": "1" });
    r.end(JSON.stringify({ choices: [{ message: { content: "Proxied Title" } }] }));
  });
  const ports: Record<string, number> = { "mcp.example.test:443": await listen(mcp), "api.example.test:443": await listen(api) };
  const asked: { to: string; auth: string | undefined }[] = [];
  const proxy = http.createServer((_q, r) => r.end());
  proxy.on("connect", (q, socket: net.Socket, head: Buffer) => {
    asked.push({ to: q.url ?? "", auth: q.headers["proxy-authorization"] });
    const port = ports[q.url ?? ""];
    if (port === undefined) return void socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    const upstream = net.connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  const trapAsked: string[] = [];
  const trap = http.createServer((_q, r) => r.end());
  trap.on("connect", (q, socket: net.Socket) => { trapAsked.push(q.url ?? ""); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
  const trapPort = await listen(trap);

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "keyed", name: "Keyed", runtime: "dsh", home: "homes/keyed", access: { kind: "api-provider", provider: "custom", key: "sk-keyed", endpoint: "https://api.example.test/v1", protocol: "chat_completions" }, models: ["sample"] },
    ],
    agentEnv: { HTTPS_PROXY: `http://user:pw@127.0.0.1:${proxyPort}` },
    mcpServers: { proxied: { type: "http", url: "https://mcp.example.test/mcp" } },
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    SSL_CERT_FILE: caFile, HTTPS_PROXY: `http://127.0.0.1:${trapPort}`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. The managed MCP server, reached only through the proxy's tunnel with its credentials: the session's id it
    //    gave in a header carried on every request after, its event-stream and 201 answers read, its 204 taken as none.
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Proxied" });
    assert.equal(made.status, 200, made.text);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(made.json.key) as { token: string }).token;
    db.close();
    const door = (method: string, params: unknown) => fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).then((r) => r.json() as Promise<any>);
    await given("the proxied server's tools listed", async () => ((await door("tools/list", {})).result?.tools ?? []).some((t: any) => t.name === "proxied__echo"), station.err, 30_000);
    const called = await door("tools/call", { name: "proxied__echo", arguments: { said: "hi" } });
    assert.ok(!called.error && called.result?.isError !== true, JSON.stringify(called));
    assert.match(JSON.stringify(called.result?.content ?? []), /echoed \{\\"said\\":\\"hi\\"\}/, JSON.stringify(called));
    assert.deepEqual(mcpSeen[0], { method: "initialize", sid: undefined });
    assert.ok(mcpSeen.length >= 4, JSON.stringify(mcpSeen));
    for (const seen of mcpSeen.slice(1)) assert.equal(seen.sid, "sid-proxied", `the session's id the server gave, read from its answer's header: ${JSON.stringify(mcpSeen)}`);
    assert.deepEqual(mcpSeen.map((s) => s.method).slice(0, 3), ["initialize", "notifications/initialized", "tools/list"]);
    assert.ok(mcpSeen.some((s) => s.method === "tools/call"));
    assert.ok(asked.some((x) => x.to === "mcp.example.test:443" && x.auth === `Basic ${Buffer.from("user:pw").toString("base64")}`), JSON.stringify(asked));

    // 2. A keyed account's title through the same proxy: a 201 is an answer (its title taken), a 204's empty body none.
    const keyed = await ask("POST", "/sessions", { runtime: "dsh", profile: "keyed", model: "sample", title: "" });
    assert.equal(keyed.status, 200, keyed.text);
    const tid = keyed.json.thread.id as number;
    assert.equal((await ask("POST", `/threads/${tid}/messages`, { text: "fix the proxy" })).status, 200);
    const titled = await ask("POST", `/threads/${tid}/regenerate-title`, {});
    assert.equal(titled.status, 200, titled.text);
    assert.equal(titled.json?.autoTitle, "Proxied Title", titled.text);
    assert.ok(asked.some((x) => x.to === "api.example.test:443" && x.auth === `Basic ${Buffer.from("user:pw").toString("base64")}`), JSON.stringify(asked));
    titleAnswer = "empty";
    assert.equal((await ask("PUT", `/threads/${tid}/title`, { title: "Kept" })).status, 200);
    const empty = await ask("POST", `/threads/${tid}/regenerate-title`, {});
    assert.notEqual(empty.status, 200, empty.text);
    assert.equal((await ask("GET", `/threads/${tid}`)).json?.title, "Kept");
    // Every tunnel of these was the proxy's agentEnv names (the station's look at its own egress too: egress.ts), never
    // the environment's own (which what the station asks for no account, a runtime's registry, may go through).
    const own = ["mcp.example.test:443", "api.example.test:443", "www.cloudflare.com:443"];
    assert.ok(asked.every((x) => own.includes(x.to)), JSON.stringify(asked));
    assert.deepEqual(trapAsked.filter((to) => own.includes(to)), [], JSON.stringify(trapAsked));
  } finally {
    await ep.close();
    await station.stop();
    for (const s of [mcp, api, proxy, trap]) { s.closeAllConnections?.(); await new Promise<void>((r) => s.close(() => r())); }
  }
});
