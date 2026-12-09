// Black-box HTTP member-door parity tests: profile check against local mock providers
// (corresponds to station/test/accounts-check.test.ts: POST /profiles/:id/check probes
// custom chat_completions provider /v1/models with Bearer auth, returns ok + filtered models
// (dropping :batch entries), surfaces 401/403 as failed, 404 as unknown, accepts decision-only
// jev provider without HTTP call, refuses unknown profile with 404 and viewer with 403)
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

test("blackbox HTTP: POST /profiles/:id/check probes custom provider /v1/models, filters :batch, handles 401/404 & jev", { skip, timeout: 60000 }, async () => {
  let mode: "ok" | "unauth" | "notfound" = "ok";
  const asked: { url: string; auth: string }[] = [];
  const providerServer = createServer((req, res) => {
    asked.push({ url: req.url ?? "", auth: String(req.headers.authorization ?? "") });
    if (mode === "unauth") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (mode === "notfound") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [{ id: "anthropic/claude-opus-5.5" }, { id: "anthropic/claude-opus-5.5:batch" }, { id: "gpt-6" }],
    }));
  });
  await new Promise<void>((r) => providerServer.listen(0, "127.0.0.1", r));
  const providerBase = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}/v1`;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      {
        id: "own-custom",
        name: "Custom",
        home: "homes/own-custom",
        access: { kind: "api-provider", provider: "custom", key: "good-key", endpoint: providerBase, protocol: "chat_completions" },
      },
      {
        id: "jev-only",
        name: "Jev",
        home: "homes/jev-only",
        access: { kind: "api-provider", provider: "jev", key: "jev-key" },
      },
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok);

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

    // 1. Viewer refused 403; unknown profile returns 404.
    assert.equal((await ask(viewer, "POST", "/profiles/own-custom/check", {})).status, 403);
    assert.equal((await ask(owner, "POST", "/profiles/no-such-profile/check", {})).status, 404);

    // 2. Custom provider returning 200 /v1/models -> state ok, :batch model filtered out, Bearer header sent.
    const rOk = await ask(owner, "POST", "/profiles/own-custom/check", {});
    assert.equal(rOk.status, 200, rOk.text);
    assert.equal(rOk.json?.check?.state ?? rOk.json?.state, "ok", rOk.text);
    const models = rOk.json?.check?.models ?? rOk.json?.models ?? [];
    assert.ok(models.includes("anthropic/claude-opus-5.5"), rOk.text);
    assert.ok(!models.includes("anthropic/claude-opus-5.5:batch"), `:batch model must be filtered: ${rOk.text}`);
    assert.ok(asked.some((q) => q.url === "/v1/models" && q.auth === "Bearer good-key"));

    // 3. 401 -> state failed; 404 -> state unknown.
    mode = "unauth";
    const rUnauth = await ask(owner, "POST", "/profiles/own-custom/check", {});
    assert.equal(rUnauth.status, 200, rUnauth.text);
    assert.equal(rUnauth.json?.check?.state ?? rUnauth.json?.state, "failed", rUnauth.text);

    mode = "notfound";
    const rNotFound = await ask(owner, "POST", "/profiles/own-custom/check", {});
    assert.equal(rNotFound.status, 200, rNotFound.text);
    assert.equal(rNotFound.json?.check?.state ?? rNotFound.json?.state, "unknown", rNotFound.text);

    // 4. Decision-only jev provider succeeds without calling providerServer.
    const beforeCount = asked.length;
    const rJev = await ask(owner, "POST", "/profiles/jev-only/check", {});
    assert.equal(rJev.status, 200, rJev.text);
    assert.equal(rJev.json?.check?.state ?? rJev.json?.state, "ok", rJev.text);
    assert.equal(asked.length, beforeCount);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    providerServer.closeAllConnections();
    await new Promise<void>((r) => providerServer.close(() => r()));
  }

  // blackbox HTTP: POST /profiles/:id/check covers anthropic-api, openrouter /key, command-code credential refusal & google-vertex local check
  {
    const seen: string[] = [];
    const mockApi = createServer((req, res) => {
      const url = req.url ?? "";
      seen.push(`${req.method} ${url}`);
      if (url.startsWith("/chat/completions")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid command-code credentials" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (url.startsWith("/v1/models")) {
        res.end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }));
        return;
      }
      if (url.startsWith("/key")) {
        res.end(JSON.stringify({ data: { label: "or-key", limit_remaining: 42 } }));
        return;
      }
      if (url.startsWith("/models")) {
        res.end(JSON.stringify({ data: [{ id: "anthropic/claude-opus-5.5" }, { id: "openai/gpt-6" }] }));
        return;
      }
      res.end("{}");
    });
    await new Promise<void>((r) => mockApi.listen(0, "127.0.0.1", r));
    const mockOrigin = `http://127.0.0.1:${(mockApi.address() as AddressInfo).port}`;

    const validVertexSa = JSON.stringify({
      type: "service_account",
      project_id: "proj-test-1",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n",
      client_email: "svc@proj-test-1.iam.gserviceaccount.com",
    });

    const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
    const a = stationDir({
      language: "en",
      profiles: [
        { id: "anth-api", name: "Anthropic", runtime: "claude", home: "homes/anth-api", access: { kind: "anthropic-api", key: "sk-ant-test-key" } },
        { id: "or-api", name: "OpenRouter", home: "homes/or-api", access: { kind: "api-provider", provider: "openrouter", key: "sk-or-test-key" } },
        { id: "cmd-code", name: "Command Code", home: "homes/cmd-code", access: { kind: "api-provider", provider: "command-code", key: "bad-cc-key" } },
        { id: "vtx-bad", name: "Vertex Bad", home: "homes/vtx-bad", access: { kind: "api-provider", provider: "google-vertex", key: "not-json" } },
        { id: "vtx-ok", name: "Vertex OK", home: "homes/vtx-ok", access: { kind: "api-provider", provider: "google-vertex", key: validVertexSa } },
      ],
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
      STILLFAIL_ANTHROPIC_API: mockOrigin,
      STILLFAIL_OPENROUTER_API: mockOrigin,
      STILLFAIL_COMMAND_CODE_API: mockOrigin,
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

      const ask = async (path: string) => {
        const bytes = Buffer.from("{}");
        const r = await adminRaw(owner.conn, "POST", path, {
          "content-type": "application/json",
          "stillfail-lang": "en",
          "content-length": String(bytes.length),
        }, bytes);
        const text = r.body.toString("utf8");
        return { status: r.status, text, json: JSON.parse(text) };
      };

      const rAnth = await ask("/profiles/anth-api/check");
      assert.equal(rAnth.status, 200, rAnth.text);
      assert.equal(rAnth.json?.check?.state ?? rAnth.json?.state, "ok", rAnth.text);

      const rOr = await ask("/profiles/or-api/check");
      assert.equal(rOr.status, 200, rOr.text);
      assert.equal(rOr.json?.check?.state ?? rOr.json?.state, "ok", rOr.text);
      assert.ok(seen.some((u) => u.includes("/key")), `expected OpenRouter /key probe, got ${JSON.stringify(seen)}`);

      // Command Code: /models returns 200, but /chat/completions returns 401 -> must fail credential check.
      const rCmd = await ask("/profiles/cmd-code/check");
      assert.equal(rCmd.status, 200, rCmd.text);
      assert.equal(rCmd.json?.check?.state ?? rCmd.json?.state, "failed", rCmd.text);
      assert.ok(seen.some((u) => u.startsWith("POST /chat/completions")), `expected Command Code POST /chat/completions, got ${JSON.stringify(seen)}`);

      // Google Vertex: invalid SA JSON -> failed; valid SA JSON -> unknown (local validation only, zero HTTP).
      const beforeVertex = seen.length;
      const rVtxBad = await ask("/profiles/vtx-bad/check");
      assert.equal(rVtxBad.status, 200, rVtxBad.text);
      assert.equal(rVtxBad.json?.check?.state ?? rVtxBad.json?.state, "failed", rVtxBad.text);
      const rVtxOk = await ask("/profiles/vtx-ok/check");
      assert.equal(rVtxOk.status, 200, rVtxOk.text);
      assert.equal(rVtxOk.json?.check?.state ?? rVtxOk.json?.state, "unknown", rVtxOk.text);
      assert.equal(seen.length, beforeVertex, "google-vertex check must be local with zero HTTP calls");
    } finally {
      await Promise.all(eps.map((e) => e.close()));
      await station.stop();
      mockApi.closeAllConnections();
      await new Promise<void>((r) => mockApi.close(() => r()));
    }
  }
});
