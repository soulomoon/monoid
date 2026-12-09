// Black-box HTTP member-door parity tests (Batch 9A): /weixin/registrations/* routes
// (corresponds to station/test/weixin.test.ts: POST /weixin/registrations starts QR flow
// against STILLFAIL_WEIXIN_BASE_URL stand-in, POST /weixin/registrations/:id/verify
// validates required code & accepts PIN, DELETE /weixin/registrations/:id cancels cleanly,
// viewer 403 RBAC, 404 on unknown registration/rebindConnectId, and cross-workspace isolation)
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

test("blackbox HTTP: /weixin/registrations start, verify, cancel, RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });

  // Mock iLink WeChat API stand-in for QR start & status polling.
  const wxServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      res.writeHead(200, { "content-type": "application/json" });
      if (path.includes("get_bot_qrcode")) {
        res.end(JSON.stringify({ qrcode: "qr-fixture-1", qrcode_img_content: "https://weixin.example.test/qr/1" }));
      } else if (path.includes("get_qrcode_status")) {
        res.end(JSON.stringify({ status: "wait" }));
      } else {
        res.end(JSON.stringify({ ret: 0 }));
      }
    });
  });
  await new Promise<void>((r) => wxServer.listen(0, "127.0.0.1", r));
  const wxBase = `http://127.0.0.1:${(wxServer.address() as AddressInfo).port}`;

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_WEIXIN_BASE_URL: wxBase,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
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
    assert.equal((await ask(homeViewer, "POST", "/weixin/registrations", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/weixin/registrations/missing/verify", { code: "1234" })).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/weixin/registrations/missing")).status, 403);

    // 2. Validation & 404s.
    assert.equal((await ask(homeOwner, "POST", "/weixin/registrations", { rebindConnectId: "no-such-wx" })).status, 404);
    assert.equal((await ask(homeOwner, "POST", "/weixin/registrations/missing/verify", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/weixin/registrations/missing/verify", { code: "1234" })).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/weixin/registrations/missing")).status, 404);

    // 3. Start QR registration in w1 -> 200 { id, url, expiresAt }.
    const started = await ask(homeOwner, "POST", "/weixin/registrations", { botName: "WxBot" });
    assert.equal(started.status, 200, started.text);
    const regId = started.json?.id as string;
    assert.ok(typeof regId === "string" && regId.length > 0, started.text);
    assert.equal(started.json?.url, "https://weixin.example.test/qr/1");
    assert.equal(typeof started.json?.expiresAt, "number");

    // 4. Cross-workspace isolation: w2 cannot verify or cancel w1's registration (404).
    assert.equal((await ask(joinedOwner, "POST", `/weixin/registrations/${encodeURIComponent(regId)}/verify`, { code: "1234" })).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/weixin/registrations/${encodeURIComponent(regId)}`)).status, 404);

    // 5. Own workspace verifies code -> 200 { ok: true }, cancels -> 200, second cancel -> 404.
    const verified = await ask(homeOwner, "POST", `/weixin/registrations/${encodeURIComponent(regId)}/verify`, { code: "654321" });
    assert.equal(verified.status, 200, verified.text);
    assert.equal(verified.json?.ok, true);

    const del1 = await ask(homeOwner, "DELETE", `/weixin/registrations/${encodeURIComponent(regId)}`);
    assert.equal(del1.status, 200, del1.text);
    const del2 = await ask(homeOwner, "DELETE", `/weixin/registrations/${encodeURIComponent(regId)}`);
    assert.equal(del2.status, 404, del2.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    wxServer.closeAllConnections();
    await new Promise<void>((r) => wxServer.close(() => r()));
  }
});
