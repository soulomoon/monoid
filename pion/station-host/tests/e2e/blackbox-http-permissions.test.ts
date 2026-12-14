// Black-box HTTP member-door parity tests: permissions request route & overview projection
// (corresponds to station/test/permissions.test.ts: POST /permissions/request enforces read-only
// viewer 403 RBAC, rejects invalid/missing grant names with 400, handles non-macOS station reply
// cleanly, and GET /overview omits macOS-only permissions on Linux) against `stillfail-station-pion`. Off a Mac there
// is no Helper (host_connects `DesktopHelper::new` makes none): no route (404, as Node's `routes` is not mounted) and
// the agents' `permissions` tool says there is nothing to grant. The Helper's own IPC (FakeHelper's `status`,
// `permissions.show`, `files.access`, `watch`) is reached only on macOS.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /permissions/request enforces viewer 403, validates grant payload & handles platform availability", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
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

    // 1. Read-only viewer is refused 403.
    const rViewer = await ask(viewer, "POST", "/permissions/request", { grant: "capture" });
    assert.equal(rViewer.status, 403, rViewer.text);

    // 2. Malformed JSON, missing grant, and unknown grant are rejected cleanly (400 or 404 when macOS helper absent).
    const rBadJson = await ask(member, "POST", "/permissions/request", "{not-json");
    assert.ok(rBadJson.status === 400 || rBadJson.status === 404, `unexpected bad json status ${rBadJson.status}: ${rBadJson.text}`);

    const rUnknown = await ask(member, "POST", "/permissions/request", { grant: "nonexistent-grant" });
    assert.ok(rUnknown.status === 400 || rUnknown.status === 404, `unexpected unknown grant status ${rUnknown.status}: ${rUnknown.text}`);

    // 3. On Linux (no macOS Helper), GET /overview omits permissions and POST /permissions/request returns 404/503 with JSON error.
    const ov = await ask(member, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    if (process.platform !== "darwin") {
      assert.equal(ov.json?.permissions, undefined);
      // No Helper, no route: every grant, known or not, malformed or not, 404 with JSON words.
      for (const body of [{ grant: "capture" }, { grant: "control" }, { grant: "files" }, { grant: "nonexistent-grant" }, {}, "{not-json"]) {
        const r = await ask(member, "POST", "/permissions/request", body);
        assert.equal(r.status, 404, `${JSON.stringify(body)}: ${r.text}`);
        assert.equal(typeof r.json?.error, "string", r.text);
      }

      // The agents' tool: nothing to grant here, asked for one or not.
      const created = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Grants" });
      assert.equal(created.status, 200, created.text);
      const mcp = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(created.json.key) as { token: string }).token;
      db.close();
      const call = async (method: string, params: unknown) => {
        const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as any;
      };
      const listed = await call("tools/list", {});
      assert.ok((listed.result?.tools ?? []).some((t: any) => t.name === "permissions"), JSON.stringify(listed).slice(0, 400));
      for (const args of [{}, { request: "capture" }, { request: "nonexistent-grant" }]) {
        const r = await call("tools/call", { name: "permissions", arguments: args });
        assert.ok(!r.error, JSON.stringify(r));
        assert.equal(r.result.content[0].text, "This station is not a Mac with still.fail Helper: there is nothing to grant here.", JSON.stringify(args));
      }
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
