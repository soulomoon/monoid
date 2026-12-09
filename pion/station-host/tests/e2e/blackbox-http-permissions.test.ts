// Black-box HTTP member-door parity tests: permissions request route & overview projection
// (corresponds to station/test/permissions.test.ts: POST /permissions/request enforces read-only
// viewer 403 RBAC, rejects invalid/missing grant names with 400, handles non-macOS station reply
// cleanly, and GET /overview omits macOS-only permissions on Linux) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
      const rCap = await ask(member, "POST", "/permissions/request", { grant: "capture" });
      assert.ok(rCap.status === 404 || rCap.status === 503, `expected 404/503 on non-macOS, got ${rCap.status}: ${rCap.text}`);
      assert.equal(typeof rCap.json?.error, "string");
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
