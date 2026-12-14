// Black-box HTTP member-door parity tests (Batch 8A): managed MCP server routes
// (GET/PUT /mcp-servers, POST /mcp-servers/reload, POST /mcp-servers/:name/reload:
// initial empty state, viewer/member 403 RBAC, invalid JSON / malformed & reserved name /
// unsupported transport 400 refusal, secret env/headers masking & preservation across patches,
// deletion via null, unknown server 404, and persistence across station restart)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /mcp-servers CRUD, masking, validation, RBAC, single reload 404, and restart persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers: [{ id: a.id, name: "a", ips: [] as string[] }],
    grant_keys: grantKeys,
    joined: [],
  };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-mem", email: "member@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, rawBody?: string | unknown) => {
      const bytes = rawBody === undefined
        ? undefined
        : Buffer.from(typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody));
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

    // 1. Initial GET /mcp-servers works for owner, member, and viewer.
    for (const [label, conn] of [["owner", owner], ["member", member], ["viewer", viewer]] as const) {
      const r = await ask(conn, "GET", "/mcp-servers");
      assert.equal(r.status, 200, `${label} GET /mcp-servers: ${r.text}`);
      assert.ok(Array.isArray(r.json?.servers), r.text);
      assert.equal(r.json.servers.length, 0);
    }

    // 2. Viewer and non-manager member are refused 403 on PUT and reload routes.
    for (const [label, conn] of [["member", member], ["viewer", viewer]] as const) {
      const putR = await ask(conn, "PUT", "/mcp-servers", { servers: {} });
      assert.equal(putR.status, 403, `${label} PUT /mcp-servers: ${putR.text}`);
      assert.deepEqual(putR.json.errorCode, { key: label === "viewer" ? "station.refused.readOnly" : "station.refused.mcp.managersOnly" }, label);
      const relAll = await ask(conn, "POST", "/mcp-servers/reload");
      assert.equal(relAll.status, 403, `${label} POST /mcp-servers/reload: ${relAll.text}`);
      assert.deepEqual(relAll.json.errorCode, { key: label === "viewer" ? "station.refused.readOnly" : "station.refused.mcp.managersOnly" }, label);
      const relOne = await ask(conn, "POST", "/mcp-servers/alpha/reload");
      assert.equal(relOne.status, 403, `${label} POST /mcp-servers/alpha/reload: ${relOne.text}`);
      assert.deepEqual(relOne.json.errorCode, { key: label === "viewer" ? "station.refused.readOnly" : "station.refused.mcp.managersOnly" }, label);
    }

    // 3. Validation errors -> 400 (bad JSON, missing servers map, malformed/reserved name, unsupported transport).
    assert.equal((await ask(owner, "PUT", "/mcp-servers", "{not-json")).status, 400);
    assert.equal((await ask(owner, "PUT", "/mcp-servers", { other: 1 })).status, 400);
    const badName = await ask(owner, "PUT", "/mcp-servers", {
      servers: { "bad name!": { command: "/bin/echo" } },
    });
    assert.equal(badName.status, 400, badName.text);
    const reservedName = await ask(owner, "PUT", "/mcp-servers", {
      servers: { stillfail: { command: "/bin/echo" } },
    });
    assert.equal(reservedName.status, 400, reservedName.text);
    const badType = await ask(owner, "PUT", "/mcp-servers", {
      servers: { bad_proto: { type: "ws", url: "ws://127.0.0.1:1/mcp" } },
    });
    assert.equal(badType.status, 400, badType.text);

    const unknownReload = await ask(owner, "POST", "/mcp-servers/nonexistent/reload");
    assert.equal(unknownReload.status, 404, unknownReload.text);
    const badEscape = await ask(owner, "POST", "/mcp-servers/%ZZ/reload");
    assert.equal(badEscape.status, 400, badEscape.text);

    // 4. Owner configures a disabled stdio server with secret env + an HTTP server with secret header.
    const saved = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        alpha: {
          command: "/bin/echo",
          args: ["hi"],
          env: { API_TOKEN: "secret-alpha-123", PLAIN_FLAG: "yes" },
          enabled: false,
        },
        beta: {
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          headers: { Authorization: "Bearer super-secret-beta" },
          enabled: false,
        },
      },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.servers.length, 2, saved.text);
    const alphaView = saved.json.servers.find((s: any) => s.name === "alpha");
    const betaView = saved.json.servers.find((s: any) => s.name === "beta");
    assert.ok(alphaView && betaView, saved.text);
    // Secrets must be masked in the API view (never leaked verbatim).
    assert.ok(!saved.text.includes("secret-alpha-123"), `secret env leaked in response: ${saved.text}`);
    assert.ok(!saved.text.includes("super-secret-beta"), `secret header leaked in response: ${saved.text}`);

    // Verify raw config.json holds the real values on disk.
    const cfg1 = readJson(join(a.data, "config.json"));
    assert.equal(cfg1?.mcpServers?.alpha?.env?.API_TOKEN, "secret-alpha-123");
    assert.equal(cfg1?.mcpServers?.beta?.headers?.Authorization, "Bearer super-secret-beta");

    // 5. Patching alpha with masked placeholder preserves existing secret, while omitting a key removes it.
    const maskedToken = alphaView.config?.env?.API_TOKEN ?? alphaView.env?.API_TOKEN;
    assert.ok(typeof maskedToken === "string" && maskedToken.length > 0 && maskedToken !== "secret-alpha-123", saved.text);
    const patched = await ask(owner, "PUT", "/mcp-servers", {
      servers: {
        alpha: {
          command: "/bin/echo",
          args: ["hi-v2"],
          env: { API_TOKEN: maskedToken },
          enabled: false,
        },
      },
    });
    assert.equal(patched.status, 200, patched.text);
    const cfg2 = readJson(join(a.data, "config.json"));
    assert.equal(cfg2?.mcpServers?.alpha?.env?.API_TOKEN, "secret-alpha-123", "masked value must preserve stored secret");
    assert.equal(cfg2?.mcpServers?.alpha?.env?.PLAIN_FLAG, undefined, "omitted env key must be removed");
    assert.deepEqual(cfg2?.mcpServers?.alpha?.args, ["hi-v2"]);

    // 6. Reload all and reload single known server succeed 200; removing beta via null deletes it.
    assert.equal((await ask(owner, "POST", "/mcp-servers/reload")).status, 200);
    assert.equal((await ask(owner, "POST", "/mcp-servers/alpha/reload")).status, 200);
    const delBeta = await ask(owner, "PUT", "/mcp-servers", { servers: { beta: null } });
    assert.equal(delBeta.status, 200, delBeta.text);
    assert.deepEqual(delBeta.json.servers.map((s: any) => s.name), ["alpha"]);

    // 7. Restart station and verify persisted servers survive reload.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner2.helloReply.ok);

    const afterRestart = await ask(owner2, "GET", "/mcp-servers");
    assert.equal(afterRestart.status, 200, afterRestart.text);
    assert.deepEqual(afterRestart.json.servers.map((s: any) => s.name), ["alpha"]);
    assert.ok(!afterRestart.text.includes("secret-alpha-123"), afterRestart.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
