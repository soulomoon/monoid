// Black-box HTTP parity tests (Batch 3E): copies/backup settings & history, move status & guards,
// retire disabled routes (POST/DELETE /retire, POST /retire/again), and local HTTP admin/peer
// Host & Origin anti-CSRF browser refusal against the compiled `stillfail-station-pion` binary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  const joined = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, member, viewer, joined, ask, close };
}

test("blackbox HTTP: copies/backup settings & history, RBAC (member/viewer 403), S3 credential redaction", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    // Only workspace owners/admins manage backup settings; member and viewer get 403.
    assert.equal((await s.ask(s.member, "GET", "/copies/settings")).status, 403);
    assert.equal((await s.ask(s.viewer, "GET", "/copies/settings")).status, 403);
    assert.equal((await s.ask(s.viewer, "PUT", "/copies/settings", { stations: [] })).status, 403);

    const init = await s.ask(s.owner, "GET", "/copies/settings");
    assert.equal(init.status, 200, init.text);
    assert.ok(init.json && typeof init.json === "object");

    // Save S3 backup target with secret key -> GET /copies/settings must never leak secretAccessKey.
    const put = await s.ask(s.owner, "PUT", "/copies/settings", {
      s3: [
        {
          id: "s3-1",
          name: "Archive Bucket",
          endpoint: "https://s3.example.test",
          region: "us-east-1",
          bucket: "bkt",
          prefix: "stillfail/",
          accessKeyId: "AKIAEXAMPLE123",
          secretAccessKey: "super-secret-s3-key-never-leak",
          enabled: true,
        },
      ],
    });
    assert.equal(put.status, 200, put.text);
    const after = await s.ask(s.owner, "GET", "/copies/settings");
    assert.equal(after.status, 200, after.text);
    assert.equal(after.text.includes("super-secret-s3-key-never-leak"), false, "secretAccessKey must not leak");

    // GET /copies/history returns history payload cleanly.
    const hist = await s.ask(s.owner, "GET", "/copies/history");
    assert.equal(hist.status, 200, hist.text);
    assert.ok(Array.isArray(hist.json.records), hist.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: move & retire routes (GET /move, POST /move validation, POST /retire disabled, DELETE /retire, POST /retire/again, viewer 403)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    // GET /move returns current move status/plan surface.
    const mv = await s.ask(s.owner, "GET", "/move");
    assert.equal(mv.status, 200, mv.text);
    assert.ok(mv.json && typeof mv.json === "object");

    // Viewer refused 403 on move/retire mutations.
    assert.equal((await s.ask(s.viewer, "POST", "/move", { to: "nope" })).status, 403);
    assert.equal((await s.ask(s.viewer, "POST", "/move/stop", {})).status, 403);
    assert.equal((await s.ask(s.viewer, "POST", "/retire", { to: "nope" })).status, 403);
    assert.equal((await s.ask(s.viewer, "DELETE", "/retire")).status, 403);
    assert.equal((await s.ask(s.viewer, "POST", "/retire/again")).status, 403);

    // Invalid POST /move (missing or unknown target) refused cleanly with 4xx.
    const badMove = await s.ask(s.owner, "POST", "/move", { to: "nonexistent-station" });
    assert.ok(badMove.status >= 400 && badMove.status < 500, `expected 4xx for bad move, got ${badMove.status}: ${badMove.text}`);

    // POST /retire stays refused (RETIRE_STARTS off), DELETE /retire and POST /retire/again report nothing retiring.
    const retStart = await s.ask(s.owner, "POST", "/retire", { to: "nonexistent-station" });
    assert.ok(retStart.status >= 400 && retStart.status < 500, `expected 4xx for disabled POST /retire, got ${retStart.status}: ${retStart.text}`);
    const retDel = await s.ask(s.owner, "DELETE", "/retire");
    assert.ok([200, 404, 409].includes(retDel.status), `DELETE /retire status ${retDel.status}: ${retDel.text}`);
    const retAgain = await s.ask(s.owner, "POST", "/retire/again");
    assert.ok([200, 400, 404, 409].includes(retAgain.status), `POST /retire/again status ${retAgain.status}: ${retAgain.text}`);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: local HTTP door anti-CSRF Host/Origin refusal on /peer/* and /admin-api/* plus /status & /overview", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const mcp = readJson(join(s.a.data, "run", "mcp.json"));
    const mcpPort = mcp?.port as number;
    assert.ok(typeof mcpPort === "number" && mcpPort > 0, `expected local mcp port, got ${JSON.stringify(mcp)}`);

    // 1. Browser Origin header on /peer/<station>/<port>/... must be refused (403).
    const peerOrigin = await fetch(`http://127.0.0.1:${mcpPort}/peer/other/8080/hi`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(peerOrigin.status, 403, `expected 403 for Origin on /peer, got ${peerOrigin.status}`);

    // 2. Non-loopback Host header on /peer/... must be refused (403) via raw HTTP request (fetch overrides Host).
    const peerHostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: mcpPort, path: "/peer/other/8080/hi", method: "GET", headers: { Host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(peerHostStatus, 403, `expected 403 for non-loopback Host, got ${peerHostStatus}`);

    // 3. Unknown peer station over valid loopback Host returns 404/502 (never hangs or 500).
    const peerUnknown = await fetch(`http://127.0.0.1:${mcpPort}/peer/unknown-station/8080/hi`);
    assert.ok([400, 404, 502].includes(peerUnknown.status), `expected 400/404/502 for unknown peer, got ${peerUnknown.status}`);

    // 4. Member door GET /status returns workspace status cleanly.
    const st = await s.ask(s.owner, "GET", "/status");
    assert.equal(st.status, 200, st.text);
    assert.ok(st.json && typeof st.json === "object");

    // 5. Local /admin-api/overview refused with foreign Origin (403).
    const adminOrigin = await fetch(`http://127.0.0.1:${mcpPort}/admin-api/overview`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(adminOrigin.status, 403, `expected 403 for foreign Origin on /admin-api, got ${adminOrigin.status}`);
  } finally {
    await s.close();
  }
});
