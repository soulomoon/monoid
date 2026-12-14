// Black-box HTTP member-door parity tests: profile check against local mock providers
// (corresponds to station/test/accounts-check.test.ts: POST /profiles/:id/check probes
// custom chat_completions provider /v1/models with Bearer auth, returns ok + filtered models
// (dropping :batch entries), surfaces 401/403 as failed, 404 as unknown, accepts decision-only
// jev provider without HTTP call, refuses unknown profile with 404 and viewer with 403)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { idToken } from "../../../../station/test/accounts-fakes.ts";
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

// One zh station, one stand-in provider (each provider under its own path) and stand-in `claude`/`codex` CLIs, for
// the Node cases asked of `checkProfile` by its words, its requests and its runtimes' status commands.
type Asked = { method: string; url: string; headers: Record<string, string>; body: any };
type Reply = { status: number; body: unknown };

async function standIn(answer: (a: Asked) => Reply) {
  const asked: Asked[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: any = text;
      try { body = text === "" ? undefined : JSON.parse(text); } catch {}
      const a: Asked = { method: req.method ?? "", url: req.url ?? "", headers: req.headers as Record<string, string>, body };
      asked.push(a);
      const r = answer(a);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    asked, base,
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}

// A stand-in Claude Code and Codex answering their status commands from files in the profile's own home (so a
// command run anywhere else fails), `claude --version` from a `version` file where it is run.
function standInClis(): string {
  const dir = fresh("clis");
  writeFileSync(join(dir, "claude"), `#!/bin/sh
case "$1" in
  --version) [ -f ./version ] || exit 1; /bin/cat ./version ;;
  auth) [ -n "$CLAUDE_CONFIG_DIR" ] && [ -f "$CLAUDE_CONFIG_DIR/status.json" ] || exit 3; /bin/cat "$CLAUDE_CONFIG_DIR/status.json" ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(dir, "codex"), `#!/bin/sh
if [ "$1" = "app-server" ]; then
  while IFS= read -r line; do
    id=\${line#*'"id":'}; id=\${id%%,*}
    case "$line" in
      *'"method":"initialize"'*) printf '{"id":%s,"result":{}}\\n' "$id" ;;
      *'"method":"model/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null}}\\n' "$id" ;;
    esac
  done
  exit 0
fi
[ "$1 $2" = "login status" ] || exit 9
[ -n "$CODEX_HOME" ] && [ -f "$CODEX_HOME/status.txt" ] || exit 3
/bin/cat "$CODEX_HOME/status.txt"
exit "$(/bin/cat "$CODEX_HOME/status.code" 2>/dev/null || echo 0)"
`, { mode: 0o755 });
  return dir;
}

async function zhStation(profiles: unknown[], extraEnv: Record<string, string>, home: string) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "zh", profiles });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = { PATH: `${standInClis()}:${binOf("a-reply")}`, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", HOME: home, ...extraEnv };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, env);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
  assert.ok(owner.helloReply.ok);
  const check = async (id: string): Promise<any> => {
    const bytes = Buffer.from("{}");
    const r = await adminRaw(owner.conn, "POST", `/profiles/${id}/check`, { "content-type": "application/json", "stillfail-lang": "zh", "content-length": String(bytes.length) }, bytes);
    const text = r.body.toString("utf8");
    assert.equal(r.status, 200, text);
    const json = JSON.parse(text);
    return json.check ?? json;
  };
  const ask = async (method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "zh", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  return { data: a.data, check, ask, stop: async () => { await ep.close(); await station.stop(); } };
}


test("blackbox HTTP: POST /profiles/:id/check asks each key where its provider says whether it works, in its words", { skip, timeout: 60000 }, async () => {
  let ccProbe = 400;
  const p = await standIn((a) => {
    const auth = a.headers.authorization;
    if (a.url.startsWith("/zen/go/")) {
      if (auth !== "Bearer good") return { status: 401, body: { error: "no" } };
      if (a.url === "/zen/go/v1/usage") return { status: 200, body: {} };
      return { status: 200, body: { data: [{ id: "m-b" }, { id: "m-a" }] } };
    }
    if (a.url.startsWith("/anth/")) return a.headers["x-api-key"] === "good" ? { status: 200, body: { data: [] } } : { status: 401, body: { error: "no" } };
    if (a.url.startsWith("/own/")) return auth === "Bearer good" ? { status: 404, body: {} } : { status: 403, body: {} };
    if (a.url.startsWith("/gw/")) return { status: 200, body: { data: [{ id: "anthropic/claude-opus-5.5" }, { id: "anthropic/claude-opus-5.5:batch" }] } };
    if (a.url === "/provider/v1/models") return { status: 200, body: { data: [{ id: "gpt-6" }, { id: "claude-opus-5-5" }] } };
    if (a.url === "/provider/v1/chat/completions") return auth !== "Bearer good" ? { status: 401, body: { error: "no" } } : { status: ccProbe, body: { error: "messages required" } };
    if (a.url === "/or/api/v1/models") return { status: 200, body: { data: [{ id: "google/gemini-4-neon" }] } };
    if (a.url === "/or/api/v1/key") {
      if (auth === "Bearer down") return { status: 502, body: {} };
      return auth === "Bearer good" ? { status: 200, body: { data: { label: "k" } } } : { status: 401, body: { error: { message: "User not found.", code: 401 } } };
    }
    return { status: 404, body: {} };
  });
  const vertex = (o: object) => JSON.stringify(o);
  const s = await zhStation([
    { id: "og-good", name: "og", runtime: "claude", home: "homes/og-good", access: { kind: "opencode-go", key: "good" } },
    { id: "og-bad", name: "og", runtime: "claude", home: "homes/og-bad", access: { kind: "opencode-go", key: "bad" } },
    { id: "anth-bad", name: "an", runtime: "claude", home: "homes/anth-bad", access: { kind: "anthropic-api", key: "bad" } },
    { id: "own-good", name: "own", home: "homes/own-good", access: { kind: "api-provider", provider: "custom", key: "good", endpoint: `${p.base}/own/v1`, protocol: "chat_completions" } },
    { id: "own-bad", name: "own", home: "homes/own-bad", access: { kind: "api-provider", provider: "custom", key: "bad", endpoint: `${p.base}/own/v1`, protocol: "chat_completions" } },
    { id: "azure", name: "az", home: "homes/azure", access: { kind: "api-provider", provider: "azure-openai", key: "k" } },
    { id: "gw", name: "gw", home: "homes/gw", access: { kind: "api-provider", provider: "custom", key: "good", endpoint: `${p.base}/gw/v1`, protocol: "chat_completions" } },
    { id: "cc-bad", name: "cc", home: "homes/cc-bad", access: { kind: "api-provider", provider: "command-code", key: "bad" } },
    { id: "cc-good", name: "cc", home: "homes/cc-good", access: { kind: "api-provider", provider: "command-code", key: "good" } },
    { id: "cc-down", name: "cc", home: "homes/cc-down", access: { kind: "api-provider", provider: "command-code", key: "good" } },
    { id: "or-revoked", name: "or", home: "homes/or-revoked", access: { kind: "api-provider", provider: "openrouter", key: "revoked" } },
    { id: "or-good", name: "or", home: "homes/or-good", access: { kind: "api-provider", provider: "openrouter", key: "good" } },
    { id: "or-down", name: "or", home: "homes/or-down", access: { kind: "api-provider", provider: "openrouter", key: "down" } },
    { id: "vx-bad", name: "vx", runtime: "agy", home: "homes/vx-bad", access: { kind: "api-provider", provider: "google-vertex", key: "not-json" } },
    { id: "vx-wrong", name: "vx", runtime: "agy", home: "homes/vx-wrong", access: { kind: "api-provider", provider: "google-vertex", key: vertex({ type: "authorized_user", project_id: "p", client_email: "a@b", private_key: "k" }) } },
    { id: "vx-ok", name: "vx", runtime: "agy", home: "homes/vx-ok", access: { kind: "api-provider", provider: "google-vertex", key: vertex({ type: "service_account", project_id: "p", client_email: "a@p.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----\n" }) } },
    { id: "jev", name: "jev", home: "homes/jev", access: { kind: "api-provider", provider: "jev", key: "k" } },
  ], {
    STILLFAIL_OPENCODE_API: `${p.base}/zen/go`,
    STILLFAIL_ANTHROPIC_API: `${p.base}/anth`,
    STILLFAIL_COMMAND_CODE_API: `${p.base}/provider/v1`,
    STILLFAIL_OPENROUTER_API: `${p.base}/or/api/v1`,
  }, fresh("home"));
  try {
    // Asked nothing: a decision-only provider, and a Vertex key read for its shape alone.
    const before = p.asked.length;
    assert.equal((await s.check("jev")).state, "ok");
    const vxBad = await s.check("vx-bad");
    assert.equal(vxBad.state, "failed");
    assert.match(vxBad.detail, /服务账号 JSON/);
    assert.equal((await s.check("vx-wrong")).state, "failed");
    const vxOk = await s.check("vx-ok");
    assert.deepEqual([vxOk.state, vxOk.models], ["unknown", null]);
    assert.equal(vxOk.detail, "密钥格式正确，需要 Antigravity CLI 才能确认可用");
    assert.equal(p.asked.length, before, "nothing asked");

    // OpenCode Go: its usage tried with the key, its models sorted; a refused key in its words.
    const good = await s.check("og-good");
    assert.deepEqual([good.state, good.detail, good.models], ["ok", "可用，2 个模型", ["m-a", "m-b"]]);
    assert.ok(p.asked.some((a) => a.url === "/zen/go/v1/usage" && a.headers.authorization === "Bearer good"));
    const bad = await s.check("og-bad");
    assert.deepEqual([bad.state, bad.detail], ["failed", "OpenCode Go 拒绝了这个 key（401）"]);
    // Quota requests can arrive after a check. Match each probe by path among the new requests.
    const anthFrom = p.asked.length;
    assert.equal((await s.check("anth-bad")).state, "failed");
    const anth = p.asked.slice(anthFrom).filter((a) => a.url === "/anth/v1/models?limit=100");
    assert.equal(anth.length, 1);
    assert.equal(anth[0]!.method, "GET");
    assert.equal(anth[0]!.headers["x-api-key"], "bad");
    // The person's own address: asked at its list, a refusal a failed key, no list only unchecked.
    assert.equal((await s.check("own-good")).state, "unknown");
    assert.equal((await s.check("own-bad")).state, "failed");
    assert.equal(p.asked.find((a) => a.url.startsWith("/own/"))!.url, "/own/v1/models");
    assert.equal((await s.check("azure")).detail, "请填写有效的接口地址（以 http 或 https 开头）");
    // A gateway's batch-only entries are not models a runtime can run.
    assert.deepEqual((await s.check("gw")).models, ["anthropic/claude-opus-5.5"]);

    // Command Code: tried at its chat completions, its list (answering any key) read only for a key it takes.
    const ccFrom = p.asked.length;
    const ccBad = await s.check("cc-bad");
    assert.deepEqual([ccBad.state, ccBad.detail], ["failed", "Command Code 拒绝了这个 key（401）"]);
    assert.ok(!p.asked.some((a) => a.url === "/provider/v1/models"), "the list not read for a refused key");
    const probes = p.asked.slice(ccFrom).filter((a) => a.url === "/provider/v1/chat/completions");
    assert.equal(probes.length, 1);
    const probe = probes[0]!;
    assert.deepEqual([probe.method, probe.url, probe.headers["content-type"], probe.body], ["POST", "/provider/v1/chat/completions", "application/json", {}]);
    const ccGood = await s.check("cc-good");
    assert.deepEqual([ccGood.state, ccGood.models], ["ok", ["claude-opus-5-5", "gpt-6"]]);
    // (a profile never checked before: the route keeps the models a profile's last check listed when one lists none)
    ccProbe = 500;
    const ccDown = await s.check("cc-down");
    assert.deepEqual([ccDown.state, ccDown.models], ["unknown", null]);

    // OpenRouter: read at /key, its public list read only for a key it takes, a /key not answering unchecked.
    const orBad = await s.check("or-revoked");
    assert.deepEqual([orBad.state, orBad.detail], ["failed", "OpenRouter 拒绝了这个 key（401）"]);
    assert.ok(!p.asked.some((a) => a.url === "/or/api/v1/models"), "the list not read for a refused key");
    const orGood = await s.check("or-good");
    assert.deepEqual([orGood.state, orGood.models], ["ok", ["google/gemini-4-neon"]]);
    const orDown = await s.check("or-down");
    assert.deepEqual([orDown.state, orDown.models], ["unknown", null], "a /key that does not answer is unchecked, never ok by the public list");
  } finally {
    await s.stop();
    await p.close();
  }
});

test("blackbox HTTP: POST /profiles/:id/check reads a subscription by its runtime's status command in its home, its login renewed and its plan read live", { skip, timeout: 90000 }, async () => {
  // What Anthropic answers, set by each step (`/anth` its API, `/token` its OAuth token endpoint).
  let answer: (a: Asked) => Reply = () => ({ status: 404, body: {} });
  const p = await standIn((a) => answer(a));
  const machineHome = fresh("home");
  const s = await zhStation([
    { id: "cl", name: "cl", runtime: "claude", home: "homes/cl", access: { kind: "subscription" } },
    { id: "cl-noplan", name: "cl", runtime: "claude", home: "homes/cl-noplan", access: { kind: "subscription" } },
    { id: "cl-renew", name: "cl", runtime: "claude", home: "homes/cl-renew", access: { kind: "subscription" } },
    { id: "cx", name: "cx", runtime: "codex", home: "homes/cx", access: { kind: "subscription" } },
    { id: "cx-tier", name: "cx", runtime: "codex", home: "homes/cx-tier", access: { kind: "subscription" } },
    { id: "machine", name: "m", runtime: "claude", home: "homes/machine", machine: true, access: { kind: "subscription" } },
    { id: "env", name: "e", runtime: "claude", home: "homes/env", access: { kind: "env" } },
  ], { STILLFAIL_ANTHROPIC_API: `${p.base}/anth`, STILLFAIL_CLAUDE_TOKEN_URL: `${p.base}/token` }, machineHome);
  const homeOf = (id: string) => {
    const h = join(s.data, "homes", id);
    mkdirSync(h, { recursive: true });
    return h;
  };
  const cl = homeOf("cl");
  const status = (dir: string, o: object) => writeFileSync(join(dir, "status.json"), JSON.stringify(o));
  const login = (dir: string, oauth: object) => writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }));
  const lasting = () => Date.now() + 3_600_000;
  const models = (tok: string) => (a: Asked) => a.headers.authorization === `Bearer ${tok}` ? { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } } : { status: 401, body: {} };
  try {
    // Its runtime's own status command, in the profile's home (the stand-in answers nowhere else), and the models
    // Anthropic lists for the token its file keeps (no keychain looked in).
    status(cl, { loggedIn: true, email: "a@x.com", subscriptionType: "max" });
    login(cl, { accessToken: "tok", expiresAt: lasting() });
    answer = (a) => (a.url.startsWith("/anth/v1/models") ? models("tok")(a) : { status: 404, body: {} });
    const claude = await s.check("cl");
    assert.deepEqual([claude.state, claude.detail, claude.models, claude.plan], ["ok", "已登录，a@x.com，max", ["claude-opus-5-5"], "max"]);
    assert.ok(p.asked.some((a) => a.url === "/anth/v1/models?limit=100" && a.headers.authorization === "Bearer tok"));
    const cx = homeOf("cx");
    writeFileSync(join(cx, "status.txt"), "Not logged in\n");
    writeFileSync(join(cx, "status.code"), "1");
    const codex = await s.check("cx");
    assert.deepEqual([codex.state, codex.detail], ["login", "未登录"]);
    // A machine profile reads the machine's login, never its home's file: the stand-in answers in neither.
    login(homeOf("machine"), { accessToken: "tok", expiresAt: lasting() });
    status(homeOf("machine"), { loggedIn: true, subscriptionType: "max" });
    assert.equal((await s.check("machine")).state, "failed", "its home is not the one the stand-in answers for");
    assert.equal((await s.check("env")).state, "unknown");

    // A Codex login's tier is its own login's claim; none for one absent or invalid.
    const cxt = homeOf("cx-tier");
    writeFileSync(join(cxt, "status.txt"), "Logged in using ChatGPT\n");
    const auth = (claims: unknown) => writeFileSync(join(cxt, "auth.json"), JSON.stringify({ tokens: { id_token: idToken(claims) } }));
    auth({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } });
    assert.equal((await s.check("cx-tier")).plan, "pro");
    auth({ "https://api.openai.com/auth": { chatgpt_plan_type: "ultra" } });
    assert.equal((await s.check("cx-tier")).plan, "ultra");
    auth({ "https://api.openai.com/auth": { chatgpt_plan_type: 42 } });
    assert.equal((await s.check("cx-tier")).plan, undefined);
    writeFileSync(join(cxt, "auth.json"), "invalid");
    assert.equal((await s.check("cx-tier")).plan, undefined);

    // Claude's former Max 20x is Ultra only when its login names that tier (Anthropic's profile saying nothing).
    answer = () => ({ status: 200, body: { data: [] } });
    status(cl, { loggedIn: true, subscriptionType: "max" });
    const tier = (t?: string, sub: string | undefined = "max") => login(cl, { accessToken: "tok", expiresAt: lasting(), subscriptionType: sub, rateLimitTier: t });
    tier("default_claude_max_20x");
    const ultra = await s.check("cl");
    assert.deepEqual([ultra.plan, ultra.detail], ["ultra", "已登录，ultra"]);
    tier("default_claude_max_5x");
    assert.equal((await s.check("cl")).plan, "max");
    tier();
    assert.equal((await s.check("cl")).plan, "max");
    // (claudePlan: "ultra" and "max_20x" are Ultra; another plan stays itself whatever its tier; no plan is none)
    status(cl, { loggedIn: true, subscriptionType: "ultra" });
    assert.equal((await s.check("cl")).plan, "ultra");
    status(cl, { loggedIn: true, subscriptionType: "max_20x" });
    assert.equal((await s.check("cl")).plan, "ultra");
    status(cl, { loggedIn: true, subscriptionType: "pro" });
    tier("default_claude_max_20x");
    assert.equal((await s.check("cl")).plan, "pro");
    // (a profile of its own: the route keeps the plan a check said before when one says none)
    const noPlan = homeOf("cl-noplan");
    status(noPlan, { loggedIn: true });
    login(noPlan, { accessToken: "tok", expiresAt: lasting(), rateLimitTier: "default_claude_max_20x" });
    assert.equal((await s.check("cl-noplan")).plan, undefined);

    // A login kept but no longer renewable is one to sign in again; one its provider cannot renew now is tried as it is
    // (a profile of its own, no models listed for it before: the route keeps those of a check before).
    const renew = homeOf("cl-renew");
    status(renew, { loggedIn: true, email: "a@x.com", subscriptionType: "max" });
    let renewal = 400;
    answer = (a) => (a.method === "POST" ? { status: renewal, body: { error: "invalid_grant" } } : models("tok")(a));
    const brief = async () => { const c = await s.check("cl-renew"); return [c.state, c.detail, c.models]; };
    login(renew, { accessToken: "tok", expiresAt: 1 });
    assert.deepEqual(await brief(), ["login", "Claude 登录已过期且无法续期，请重新登录", null]);
    login(renew, { accessToken: "tok", expiresAt: 1, refreshToken: "spent" });
    const renewFrom = p.asked.length;
    assert.deepEqual(await brief(), ["login", "Claude 登录续期被拒绝（400），请重新登录", null]);
    const renewals = p.asked.slice(renewFrom).filter((a) => a.url === "/token");
    assert.equal(renewals.length, 1);
    assert.equal(renewals[0]!.method, "POST");
    renewal = 503;
    assert.equal((await brief())[0], "ok");
    // The machine's login, the same: its refusal makes it one to sign in again.
    const machineClaude = join(machineHome, ".claude");
    mkdirSync(machineClaude, { recursive: true });
    status(machineClaude, { loggedIn: true, email: "a@x.com", subscriptionType: "max" });
    login(machineClaude, { accessToken: "tok", expiresAt: 1, refreshToken: "spent" });
    renewal = 401;
    const machineCheck = await s.check("machine");
    assert.deepEqual([machineCheck.state, machineCheck.detail], ["login", "Claude 登录续期被拒绝（401），请重新登录"]);

    // Its renewal failing with the old token refused fails it; a token refused is renewed once and tried again.
    let renewed: Reply = { status: 503, body: { error: "unavailable" } };
    let listed = models("new");
    answer = (a) => (a.method === "POST" ? renewed : listed(a));
    const old = (expiresAt: number) => login(cl, { accessToken: "old", refreshToken: "ref", expiresAt });
    old(1);
    const expiredFail = await s.check("cl");
    assert.equal(expiredFail.state, "failed");
    assert.ok(expiredFail.detail.includes("503"), expiredFail.detail);
    old(lasting());
    renewed = { status: 200, body: { access_token: "new", refresh_token: "ref2", expires_in: 3600 } };
    const recovered = await s.check("cl");
    assert.deepEqual([recovered.state, recovered.models], ["ok", ["claude-opus-5-5"]]);
    old(lasting());
    renewed = { status: 503, body: { error: "unavailable" } };
    const retryFail = await s.check("cl");
    assert.equal(retryFail.state, "failed");
    assert.ok(retryFail.detail.includes("503"), retryFail.detail);
    old(lasting());
    renewed = { status: 400, body: { error: "invalid_grant" } };
    assert.equal((await s.check("cl")).state, "login");
    old(lasting());
    renewed = { status: 200, body: { access_token: "still-bad", refresh_token: "ref3", expires_in: 3600 } };
    listed = () => ({ status: 401, body: {} });
    const still401 = await s.check("cl");
    assert.deepEqual([still401.state, still401.detail], ["login", "登录已过期或失效"]);

    // Its plan read live from /api/oauth/profile over what its login keeps; that read refused, what it keeps.
    status(cl, { loggedIn: true, email: "lin@example.com", subscriptionType: "max" });
    let profileReply: Reply = { status: 200, body: { account: { has_claude_max: true, has_claude_pro: false }, organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x", plan_display_name: "Ultra" } } };
    answer = (a) => (a.url === "/anth/api/oauth/profile" ? profileReply : { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } });
    tier("default_claude_max_5x");
    const upgraded = await s.check("cl");
    assert.deepEqual([upgraded.state, upgraded.plan, upgraded.detail], ["ok", "ultra", "已登录，lin@example.com，ultra"]);
    assert.ok(p.asked.some((a) => a.url === "/anth/api/oauth/profile" && a.headers.authorization === "Bearer tok"));
    tier("default_claude_max_20x");
    profileReply = { status: 200, body: { account: { has_claude_max: true, has_claude_pro: false }, organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x", plan_display_name: null } } };
    const downMax = await s.check("cl");
    assert.deepEqual([downMax.state, downMax.plan], ["ok", "max"]);
    profileReply = { status: 200, body: { account: { has_claude_max: false, has_claude_pro: true }, organization: { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai", plan_display_name: null } } };
    const downPro = await s.check("cl");
    assert.deepEqual([downPro.state, downPro.plan], ["ok", "pro"]);
    profileReply = { status: 403, body: { error: "forbidden" } };
    const fallback = await s.check("cl");
    assert.deepEqual([fallback.state, fallback.plan], ["ok", "ultra"]);

    // `claude --version`'s version is the User-Agent of every request of the check; none made up without it.
    const ua = "claude-cli/2.1.100 (external, cli)";
    status(cl, { loggedIn: true, email: "a@x.com", subscriptionType: "max" });
    answer = (a) => {
      if (a.method === "POST") return { status: 200, body: { access_token: "new", refresh_token: "ref2", expires_in: 3600 } };
      if (a.url === "/anth/api/oauth/profile") {
        return a.headers.authorization === "Bearer new"
          ? { status: 200, body: { organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x", plan_display_name: "Ultra" } } }
          : { status: 401, body: {} };
      }
      return models("new")(a);
    };
    writeFileSync(join(cl, "version"), "2.1.100 (Claude Code)\n");
    old(lasting());
    let from = p.asked.length;
    const withVersion = await s.check("cl");
    assert.deepEqual([withVersion.state, withVersion.models, withVersion.plan], ["ok", ["claude-opus-5-5"], "ultra"]);
    assert.deepEqual(p.asked.slice(from).map((r) => [r.method, r.url, r.headers["user-agent"]]), [
      ["GET", "/anth/v1/models?limit=100", ua],
      ["POST", "/token", ua],
      ["GET", "/anth/v1/models?limit=100", ua],
      ["GET", "/anth/api/oauth/profile", ua],
    ]);
    rmSync(join(cl, "version"));
    old(1);
    from = p.asked.length;
    assert.equal((await s.check("cl")).state, "ok");
    assert.equal(p.asked.length - from, 3);
    for (const req of p.asked.slice(from)) assert.ok(!String(req.headers["user-agent"] ?? "").startsWith("claude-cli/"));
  } finally {
    await s.stop();
    await p.close();
  }
});


test("blackbox HTTP: POST /automatic-decisions/refresh probes each profile's decision models with its own credentials, small ones first, real logprobs alone", { skip, timeout: 60000 }, async () => {
  const logprobs = (best: string) => ({
    choices: [{ logprobs: { content: [{ top_logprobs: ["A", "B", "C", "D"].map((token) => ({ token, logprob: Math.log(token === best ? 0.97 : 0.01) })) }] } }],
  });
  const ORDER = ["glm-5.1", "deepseek-v4-pro", "gpt-6-luna", "deepseek-flash", "qwen3.7-max", "qwen3.8-flash", "deepseek-v4.1-flash", "kimi-k2.7-thinking"];
  let valid = false;
  const p = await standIn((a) => {
    if (a.url === "/dec/chat/completions") return { status: 200, body: valid ? logprobs("B") : { choices: [{ message: { content: "B" } }] } };
    if (a.url === "/api/v1/models") return { status: 200, body: { data: [{ id: "big-model" }, { id: "qwen3.8-flash" }] } };
    if (a.url === "/ord/v1/models") return { status: 200, body: { data: ORDER.map((id) => ({ id })) } };
    if (a.url.endsWith("/chat/completions")) return { status: 200, body: logprobs("B") };
    if (a.url.startsWith("/anth/v1/models")) return { status: 200, body: { data: [{ id: "claude-opus-5-5" }] } };
    return { status: 404, body: {} };
  });
  const s = await zhStation([
    { id: "dec-env", name: "env", runtime: "codex", home: "homes/dec-env", access: { kind: "env" }, env: { OPENAI_API_KEY: "private-profile-key", OPENAI_BASE_URL: `${p.base}/dec` }, models: ["gpt-6-luna"] },
    { id: "dec-api", name: "api", home: "homes/dec-api", access: { kind: "api-provider", provider: "custom", endpoint: `${p.base}/api/v1`, protocol: "chat_completions", key: "provider-key" } },
    { id: "dec-order", name: "ord", home: "homes/dec-order", access: { kind: "api-provider", provider: "custom", endpoint: `${p.base}/ord/v1`, protocol: "chat_completions", key: "k" } },
    { id: "dec-sub", name: "sub", runtime: "claude", home: "homes/dec-sub", access: { kind: "subscription" } },
  ], { STILLFAIL_ANTHROPIC_API: `${p.base}/anth` }, fresh("home"));
  const sub = join(s.data, "homes", "dec-sub");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "status.json"), JSON.stringify({ loggedIn: true, subscriptionType: "max" }));
  writeFileSync(join(sub, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: Date.now() + 3_600_000 } }));
  try {
    const refresh = async () => {
      const r = await s.ask("POST", "/automatic-decisions/refresh", {});
      assert.equal(r.status, 200, r.text);
      return r.text;
    };
    const decisionOf = async (id: string) => {
      const ov = (await s.ask("GET", "/overview")).json;
      return { profile: ov.profiles.find((x: any) => x.id === id), text: JSON.stringify(ov) };
    };
    await refresh();
    const envProbes = p.asked.filter((a) => a.url === "/dec/chat/completions");
    assert.ok(envProbes.length > 0, "the env profile's endpoint asked");
    for (const a of envProbes) {
      assert.equal(a.headers.authorization, "Bearer private-profile-key");
      assert.deepEqual([a.body.model, a.body.reasoning_effort, a.body.max_completion_tokens], ["gpt-6-luna", "none", 1]);
    }
    // A model name and a generated answer are not logprobs.
    assert.notEqual((await decisionOf("dec-env")).profile.check.decision.state, "ready");
    valid = true;
    await refresh();
    const env = await decisionOf("dec-env");
    assert.deepEqual([env.profile.check.decision.state, env.profile.check.decision.model], ["ready", "gpt-6-luna"]);
    assert.ok(!env.text.includes("private-profile-key"), "the capability never says the key");

    // A provider profile: asked at its chat endpoint with its own key, the small model that does not think first.
    const api = (await decisionOf("dec-api")).profile.check.decision;
    assert.deepEqual([api.state, api.model], ["ready", "qwen3.8-flash"]);
    const apiProbes = p.asked.filter((a) => a.url === "/api/v1/chat/completions");
    assert.equal(apiProbes[0]!.body.model, "qwen3.8-flash", "the small model that does not think is asked first");
    assert.equal(apiProbes[0]!.headers.authorization, "Bearer provider-key");
    assert.equal(apiProbes[0]!.headers["x-opencode-session"], undefined);
    // Small models that do not think come first: the order they are asked in, and verified in.
    const want = ["qwen3.8-flash", "deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-pro", "gpt-6-luna", "qwen3.7-max", "glm-5.1", "kimi-k2.7-thinking"];
    const ordered = p.asked.filter((a) => a.url === "/ord/v1/chat/completions").map((a) => a.body.model);
    assert.deepEqual(ordered.slice(-want.length), want);
    assert.deepEqual((await decisionOf("dec-order")).profile.check.decision.models, want);
    // A subscription's model names are not API access.
    const subCheck = (await decisionOf("dec-sub")).profile.check;
    assert.deepEqual([subCheck.state, subCheck.decision.state], ["ok", "unsupported"]);
  } finally {
    await s.stop();
    await p.close();
  }
});
