// Black-box HTTP member-door parity tests: profile configuration CRUD & validation
// (corresponds to station/test/accounts-config.test.ts: POST /profiles creates keyed &
// api-provider profiles, rejects invalid ids/unknown providers/missing keys with 400,
// PUT /profiles/:id updates name/models/enabled, DELETE /profiles/:id removes profile
// and persists config.json, and enforces manager-only RBAC) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, http, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /profiles CRUD enforces validation, access-kind runtimes, config.json persistence & manager RBAC", { skip, timeout: 60000 }, async () => {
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

    // 1. RBAC: read-only viewer cannot create or delete profiles (403).
    assert.equal((await ask(viewer, "POST", "/profiles", { id: "v1", name: "V1", access: { kind: "anthropic-api", key: "k" } })).status, 403);
    assert.equal((await ask(viewer, "DELETE", "/profiles/cc")).status, 403);

    // 2. Validation errors: bad id (uppercase), unknown provider, missing key for opencode-go, azure-openai without endpoint.
    assert.equal((await ask(owner, "POST", "/profiles", { id: "BAD_ID", name: "Bad", access: { kind: "anthropic-api", key: "k" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-nope", name: "Nope", access: { kind: "api-provider", provider: "nope", key: "k" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-empty", name: "Empty", access: { kind: "opencode-go" } })).status, 400);
    assert.equal((await ask(owner, "POST", "/profiles", { id: "p-az", name: "Az", access: { kind: "api-provider", provider: "azure-openai", key: "k" } })).status, 400);

    // 3. Create custom api-provider profile pointing at local mock server -> succeeds, runs dsh/pi, persisted in config.json.
    const mockProvider = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "model-alpha" }] }));
    });
    await new Promise<void>((r) => mockProvider.listen(0, "127.0.0.1", r));
    const mockBase = `http://127.0.0.1:${(mockProvider.address() as AddressInfo).port}/v1`;
    try {
      const created = await ask(owner, "POST", "/profiles", {
        id: "ds-api",
        name: "Custom API",
        access: { kind: "api-provider", provider: "custom", key: "sk-custom-test", endpoint: mockBase, protocol: "chat_completions" },
        models: ["model-alpha"],
      });
      assert.equal(created.status, 200, created.text);
      const createdId = created.json?.id ?? "ds-api";
      const ov = await ask(owner, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      const dsView = ov.json.profiles.find((pr: any) => pr.id === createdId);
      assert.ok(dsView, `created profile missing from overview: ${ov.text}`);
      assert.ok(Array.isArray(dsView.runtimes) && dsView.runtimes.includes("dsh"), JSON.stringify(dsView));

      // 4. Update profile name and models via PUT /profiles/:id.
      const updated = await ask(owner, "PUT", `/profiles/${encodeURIComponent(createdId)}`, {
        name: "Custom API Updated",
        models: ["model-alpha", "model-beta"],
      });
      assert.equal(updated.status, 200, updated.text);
      const cfgAfterPut = readJson(join(a.data, "config.json"));
      const persisted = cfgAfterPut?.profiles?.find((pr: any) => pr.id === createdId);
      assert.equal(persisted?.name, "Custom API Updated");
      assert.deepEqual(persisted?.models, ["model-alpha", "model-beta"]);

      // 5. Delete profile via DELETE /profiles/:id -> removed from config.json; deleting again is refused 400 (accounts/index.ts `deleteProfile`: no such profile).
      const del = await ask(owner, "DELETE", `/profiles/${encodeURIComponent(createdId)}`);
      assert.equal(del.status, 200, del.text);
      assert.equal(readJson(join(a.data, "config.json"))?.profiles?.some((pr: any) => pr.id === createdId), false);
      assert.equal((await ask(owner, "DELETE", `/profiles/${encodeURIComponent(createdId)}`)).status, 400);
    } finally {
      mockProvider.closeAllConnections();
      await new Promise<void>((r) => mockProvider.close(() => r()));
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// Every runtime a client of now knows, and profile services: GET /overview then says each profile's runtimes whole
// (runtime-compat.ts projects them for older clients).
const ALL_RUNTIMES = { "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot,kiro,fx", "stillfail-profile-services": "1" };

test("blackbox HTTP: config.json is checked as accounts/check.ts checks it (refusals in words, what passes), never written when refused, read as hubConfig reads it, and its access given to Claude Code as accessEnv gives it", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  // The fake Claude Code says what it was started with before it answers (its environment, one file a process).
  const out = fresh("out");
  const path = binOf("a-reply");
  renameSync(join(path, "claude"), join(path, "claude-real"));
  writeFileSync(join(path, "claude"), `#!/bin/sh\n/usr/bin/env > "$FAKE_OUT/env-$$"\nexec "$(dirname "$0")/claude-real" "$@"\n`);
  chmodSync(join(path, "claude"), 0o755);
  const station = await launch(a.data, a.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_PARTS_DOOR: "1" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...ALL_RUNTIMES, ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    // The station's config written whole, as the parts write it (`config.put`): checked first, written only if taken.
    const put = async (cfg: unknown) => {
      const r = await http(station.door, "/parts/ask/config.put", { raw: Buffer.from(JSON.stringify(cfg)) });
      return r.status === 200 ? "accepted" : `${r.status} ${r.json?.error ?? r.text}`;
    };

    // 1. What cannot run is refused in words (accounts/check.ts), and the file stays byte for byte as it was.
    const before = readFileSync(join(a.data, "config.json"), "utf8");
    const refused: Array<[unknown, string | RegExp]> = [
      [{ profiles: [{ id: "A", home: "h" }] }, 'profile id "A": use lowercase letters, digits and dashes'],
      [{ profiles: [{ id: "a", home: "h" }] }, "profile a: env needs a runtime (claude, codex or dsh)"],
      [{ profiles: [{ id: "a", home: "", runtime: "claude" }] }, "profile a: home is required"],
      [{ profiles: [{ id: "a", home: "h", access: { kind: "opencode-go" } }] }, "profile a: access opencode-go needs a key"],
      [{ connects: [{ id: "c", bind: { runtime: "claude", effort: "minimal" } }] }, "connect c: claude has no effort minimal; use low, medium, high, xhigh, max"],
      [{ connects: [{ id: "c", bind: { runtime: "agy", effort: "ultra" } }] }, "connect c: agy has no effort ultra; use none, minimal, low, medium, high, xhigh, max"],
      [{ connects: [{ id: "c", bind: { runtime: "cursor", effort: "high" } }] }, "connect c: cursor has no effort high"],
      [{ connects: [{ id: "c", bind: { runtime: "claude" } }, { id: "c", bind: { runtime: "claude" } }] }, "duplicate connect id c"],
      [{ profiles: [{ id: "a", home: "h", runtime: "claude" }, { id: "a", home: "h", runtime: "claude" }] }, "duplicate profile id a"],
      [{ connects: [{ id: "c", kind: "teams", bind: { runtime: "claude" } }] }, "connect c: unknown kind teams"],
      [{ profiles: [{ id: "p", home: "h", access: { kind: "api-provider", provider: "nope", key: "k" } }] }, "profile p: api-provider needs a known provider"],
      [{ profiles: [{ id: "p", home: "h", access: { kind: "api-provider", provider: "azure-openai", key: "k" } }] }, "profile p: Azure OpenAI needs an endpoint address"],
      [{ connects: [{ id: "c", bind: { runtime: "nope" } }] }, /unknown variant `nope`/],
      [{ automaticDecisions: { completion: { enabled: true, model: "m", extra: 1 } } }, /unknown field `extra`/],
    ];
    for (const [cfg, words] of refused) {
      const got = await put(cfg);
      if (typeof words === "string") assert.equal(got, `400 ${words}`, JSON.stringify(cfg));
      else assert.match(got, new RegExp(`^400 .*${words.source}`), JSON.stringify(cfg));
      assert.equal(readFileSync(join(a.data, "config.json"), "utf8"), before, `refused ${JSON.stringify(cfg)} left config.json as it was`);
    }

    // 2. What passes: an Anthropic key whatever runtime it names, codex's own effort levels, agy's thinking levels, the
    //    cloudflare access setting of before and what the station does not know (kept as written), a maxConcurrentTurns
    //    left in it, nothing at all.
    for (const cfg of [
      { profiles: [{ id: "a", home: "h", runtime: "codex", access: { kind: "anthropic-api", key: "k" } }] },
      { connects: [{ id: "c", bind: { runtime: "codex", effort: "ultra" } }] },
      { connects: [{ id: "c", bind: { runtime: "agy", effort: "high" } }] },
      { admin: { access: { teamDomain: "afk", aud: "a" } }, connects: [], future: { x: 1 } },
      { maxConcurrentTurns: 1 },
      {},
    ]) {
      assert.equal(await put(cfg), "accepted", JSON.stringify(cfg));
      assert.deepEqual(readJson(join(a.data, "config.json")), cfg, "written whole, as given");
    }

    // 3. A config from before providers loads as it was: each key runs every runtime it can, an env profile its own; a
    //    profile on the machine's login loses the 「本机」 it was named with, another keeps its name as written.
    const sub = { runtime: "codex", home: "homes/m", access: { kind: "subscription" } };
    assert.equal(await put({ language: "en", profiles: [
      { id: "go", home: "homes/go", access: { kind: "opencode-go", key: "k" } },
      { id: "an", home: "homes/an", access: { kind: "anthropic-api", key: "k" } },
      { id: "e", home: "homes/e", runtime: "codex", access: { kind: "env" } },
      { id: "p", home: "homes/p", access: { kind: "api-provider", provider: "deepseek", key: "k" } },
      { id: "or", home: "homes/or", access: { kind: "api-provider", provider: "openrouter", key: "k-or" }, model: "small" },
      { ...sub, id: "machine-codex", machine: true, name: "b@x.com（本机）" },
      { ...sub, id: "machine-claude", machine: true, name: "Local Claude Code" },
      { ...sub, id: "other", name: "a@x.com（本机）" },
    ] }), "accepted");
    const want: Record<string, [string | undefined, string[]]> = {
      go: [undefined, ["claude", "codex", "dsh", "pi"]], an: [undefined, ["claude", "dsh", "pi"]], e: [undefined, ["codex"]], p: [undefined, ["dsh", "pi"]],
      "machine-codex": ["b@x.com", ["codex"]], "machine-claude": ["Claude Code", ["codex"]], other: ["a@x.com（本机）", ["codex"]],
    };
    const ov = await given("the overview read with the new config", async () => {
      const r = await ask("GET", "/overview");
      return r.status === 200 && (r.json?.profiles ?? []).some((x: any) => x.id === "other") ? r.json : null;
    }, station.err);
    for (const [id, [name, runtimes]] of Object.entries(want)) {
      const got = ov.profiles.find((x: any) => x.id === id);
      assert.ok(got, `${id} in ${JSON.stringify(ov.profiles)}`);
      assert.deepEqual(got.runtimes, runtimes, id);
      if (name !== undefined) assert.equal(got.name, name, id);
    }

    // 4. Each access is given to Claude Code its own way (agents/profiles.ts accessEnv): an Anthropic key as its key,
    //    opencode go through its gateway with its small model, OpenRouter's Anthropic endpoint with the key as a bearer.
    const envOf = async (profile: string) => {
      const known = new Set(readdirSync(out).filter((f) => f.startsWith("env-")));
      const s = await ask("POST", "/sessions", { runtime: "claude", profile, title: `env ${profile}` });
      assert.equal(s.status, 200, s.text);
      assert.ok((await ask("POST", `/threads/${s.json.thread.id}/messages`, { text: "hi" })).status < 300);
      const file = await given(`claude started on ${profile}`, () => readdirSync(out).find((f) => f.startsWith("env-") && !known.has(f)), station.err);
      const text = await given(`claude's environment on ${profile}`, () => { const t = readFileSync(join(out, file), "utf8"); return t.includes("PATH=") ? t : null; }, station.err);
      const env: Record<string, string> = {};
      for (const line of text.split("\n")) { const i = line.indexOf("="); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1); }
      return env;
    };
    const an = await envOf("an");
    assert.equal(an.ANTHROPIC_API_KEY, "k");
    assert.equal(an.ANTHROPIC_BASE_URL, undefined);
    const go = await envOf("go");
    assert.deepEqual([go.ANTHROPIC_BASE_URL, go.ANTHROPIC_API_KEY, go.ANTHROPIC_SMALL_FAST_MODEL, go.ANTHROPIC_DEFAULT_HAIKU_MODEL, go.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC],
      ["https://opencode.ai/zen/go", "k", "claude-haiku-5-5", "claude-haiku-5-5", "1"]);
    assert.match(go.ANTHROPIC_CUSTOM_HEADERS ?? "", /^x-opencode-session: /);
    const or = await envOf("or");
    assert.deepEqual([or.ANTHROPIC_BASE_URL, or.ANTHROPIC_AUTH_TOKEN, or.ANTHROPIC_API_KEY, or.ANTHROPIC_SMALL_FAST_MODEL], ["https://openrouter.ai/api", "k-or", "", "small"]);
    assert.equal(existsSync(join(out, "never")), false);
  } finally {
    await ep.close();
    await station.stop();
  }
});
