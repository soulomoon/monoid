// Black-box HTTP member-door parity tests: ADB phone duplex door authorization & error handling
// (corresponds to station/test/adb.test.ts: member-door `/admin/api/adb` duplex stream refuses
// read-only viewers with 403, rejects malformed/unknown adb ops cleanly, and accepts an authorized
// member phone share stream with status reply) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: member-door /admin/api/adb duplex enforces RBAC, rejects invalid ops & handles authorized share", { skip, timeout: 60000 }, async () => {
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

    // 1. Read-only viewer attempting adb duplex share is rejected with 403.
    const sViewer = await viewer.conn.openBi();
    await writeLine(sViewer, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "share", phone: randomBytes(16).toString("hex"), name: "Pixel" },
    });
    await sViewer.finish();
    const rViewer = new LineReader(sViewer);
    const hViewer = await rViewer.line();
    assert.equal(hViewer.status, 403, `viewer adb share must be 403, got ${JSON.stringify(hViewer)}`);

    // 2. Member sending unknown adb op is rejected with 400.
    const sBadOp = await member.conn.openBi();
    await writeLine(sBadOp, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "bogus" },
    });
    await sBadOp.finish();
    const rBadOp = new LineReader(sBadOp);
    const hBadOp = await rBadOp.line();
    assert.equal(hBadOp.status, 400, `unknown adb op must be 400, got ${JSON.stringify(hBadOp)}`);

    // 3. Member sending valid adb share with multiline label opens duplex stream, sanitizes name to one line, appears in MCP device_list, and disappears on disconnect.
    const phoneId = randomBytes(16).toString("hex");
    const sShare = await member.conn.openBi();
    await writeLine(sShare, {
      method: "POST",
      path: "/admin/api/adb",
      headers: { "stillfail-lang": "en" },
      adb: { op: "share", phone: phoneId, name: "Pixel\r\n9 Pro\tLab" },
    });
    const rShare = new LineReader(sShare);
    const hShare = await rShare.line();
    assert.equal(hShare.status, 200, `authorized adb share expected 200 head, got ${JSON.stringify(hShare)}`);

    // Create a w1 session and verify MCP device_list sees the shared phone with a single-line sanitized label.
    const sessBody = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "ADB Chat" }));
    const made = await adminRaw(member.conn, "POST", "/sessions", { "content-type": "application/json", "content-length": String(sessBody.length), "stillfail-lang": "en" }, sessBody);
    assert.equal(made.status, 200, made.body.toString("utf8"));
    const skey = JSON.parse(made.body.toString("utf8")).key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const tok = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(skey) as { token: string }).token;
    db.close();
    const mcpPort = await given("mcp port", () => readJson(join(a.data, "run", "mcp.json"))?.port ?? readJson(join(a.data, "run", "ports.json"))?.mcp ?? null, station.err) as number;
    const mcpCall = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
        const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
          let out = "";
          res.on("data", (d) => (out += d));
          res.on("end", () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(out)); } });
        });
        req.on("error", reject);
        req.end(payload);
      });

    const phonesBefore = await given("shared phone listed in device_list", async () => {
      const res = await mcpCall(1, "tools/call", { name: "device_list", arguments: {} });
      const j = JSON.parse(res.result?.content?.[0]?.text ?? "{}");
      const phones = (j.phones ?? []) as any[];
      return phones.length > 0 ? phones : null;
    }, station.err);
    const shared = phonesBefore.find((x: any) => x.phone === phoneId || x.id === phoneId) ?? phonesBefore[0];
    assert.ok(shared, JSON.stringify(phonesBefore));
    const shownName = String(shared.name ?? shared.label ?? "");
    assert.ok(!/[\r\n]/.test(shownName), `phone label must be single-line sanitized: ${JSON.stringify(shared)}`);

    // Closing the member's share connection retires the phone cleanly.
    await sShare.reset(0);
    member.conn.close(0, "done");
    await given("shared phone removed after disconnect", async () => {
      const res = await mcpCall(2, "tools/call", { name: "device_list", arguments: {} });
      const j = JSON.parse(res.result?.content?.[0]?.text ?? "{}");
      return ((j.phones ?? []) as any[]).length === 0;
    }, station.err);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
