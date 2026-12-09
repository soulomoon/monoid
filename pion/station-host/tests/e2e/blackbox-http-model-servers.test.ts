// Black-box HTTP member-door parity tests: local model server providers & overview apiProviders
// (corresponds to station/test/model-servers.test.ts: GET /overview exposes apiProviders
// catalogue including local model server recipes (ollama, lm-studio, llama-cpp, portato)
// with structured provider metadata, and custom/local api-provider profiles project cleanly)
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

test("blackbox HTTP: GET /overview projects apiProviders with local model server recipes & validates provider profiles", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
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

    // 1. GET /overview includes apiProviders array with static local providers (ollama, custom) and cloud providers.
    const ov = await ask("GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.ok(Array.isArray(ov.json?.apiProviders), `expected apiProviders array: ${ov.text}`);
    const ids = new Set(ov.json.apiProviders.map((pr: any) => pr.id));
    assert.ok(ids.has("ollama"), `missing ollama in apiProviders: ${[...ids]}`);
    assert.ok(ids.has("custom"), `missing custom in apiProviders: ${[...ids]}`);
    assert.ok(ids.has("deepseek"), `missing deepseek in apiProviders: ${[...ids]}`);
    const ollamaMeta = ov.json.apiProviders.find((pr: any) => pr.id === "ollama");
    assert.equal(ollamaMeta.group, "local");
    assert.equal(ollamaMeta.name, "Ollama");

    // 2. Creating an ollama profile pointing at a local mock Ollama server works without an API key and persists in config.json.
    const mockOllama = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "llama3.3" }] }));
    });
    await new Promise<void>((r) => mockOllama.listen(0, "127.0.0.1", r));
    const ollamaEndpoint = `http://127.0.0.1:${(mockOllama.address() as AddressInfo).port}/v1`;
    try {
      const addOllama = await ask("POST", "/profiles", {
        id: "local-ollama",
        name: "Local Ollama",
        access: { kind: "api-provider", provider: "ollama", endpoint: ollamaEndpoint },
        models: ["llama3.3"],
      });
      assert.equal(addOllama.status, 200, addOllama.text);
      const ov2 = await ask("GET", "/overview");
      assert.equal(ov2.status, 200, ov2.text);
      const createdId = addOllama.json?.id ?? "local-ollama";
      const found = ov2.json.profiles.find((pr: any) => pr.id === createdId);
      assert.ok(found, `ollama profile missing in overview: ${ov2.text}`);
      assert.equal(found.provider ?? found.access?.provider, "ollama");
    } finally {
      mockOllama.closeAllConnections();
      await new Promise<void>((r) => mockOllama.close(() => r()));
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
