// Black-box HTTP member-door parity tests (Batch 8A): workspace-settings, tools/access,
// search/settings, auto-chats, and archiving routes (GET/PUT /workspace-settings with rev
// monotonicity & workspace isolation, GET/PUT /tools/access, PUT /search/settings,
// PUT /auto-chats, PUT /archiving: manager-only 403 RBAC, 400 validation, overview reflection,
// and persistence across station restart) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /workspace-settings, /tools/access, /search/settings, /auto-chats, /archiving RBAC, validation & restart persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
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
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let station = await launch(a.data, a.app, env);
  let eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-ana", email: "ana@example.com" }));
    const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-ivy", email: "ivy@example.com" }));
    const w2Owner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && w2Owner.helloReply.ok);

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

    // 1. GET /workspace-settings & GET /tools/access initial defaults for member/viewer.
    const wsInit = await ask(viewer, "GET", "/workspace-settings");
    assert.equal(wsInit.status, 200, wsInit.text);
    assert.equal(wsInit.json?.workspaceSettings, null);

    const toolsInit = await ask(viewer, "GET", "/tools/access");
    assert.equal(toolsInit.status, 200, toolsInit.text);
    assert.equal(toolsInit.json?.access, "off");
    assert.deepEqual(toolsInit.json?.levels, ["off", "read", "full"]);

    // 2. Non-manager member & viewer are refused 403 on all 5 manager-only PUT routes.
    for (const [label, conn] of [["member", member], ["viewer", viewer]] as const) {
      assert.equal((await ask(conn, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: true, rev: 1, at: 1000 } })).status, 403, `${label} ws`);
      assert.equal((await ask(conn, "PUT", "/tools/access", { access: "read" })).status, 403, `${label} tools`);
      assert.equal((await ask(conn, "PUT", "/search/settings", { personal: true })).status, 403, `${label} search`);
      assert.equal((await ask(conn, "PUT", "/auto-chats", { enabled: false })).status, 403, `${label} auto-chats`);
      assert.equal((await ask(conn, "PUT", "/archiving", { days: 14, slackDays: 7, reviewed: true })).status, 403, `${label} archiving`);
    }

    // 3. Validation errors -> 400.
    assert.equal((await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: "yes", rev: 1, at: 1000 } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: true, rev: 0, at: 1000 } })).status, 400);
    assert.equal((await ask(owner, "PUT", "/tools/access", { access: "root" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/search/settings", { personal: "yes" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/auto-chats", { enabled: "no" })).status, 400);
    assert.equal((await ask(owner, "PUT", "/archiving", { days: -1, slackDays: 7, reviewed: true })).status, 400);
    assert.equal((await ask(owner, "PUT", "/archiving", { days: 400, slackDays: 7, reviewed: true })).status, 400);

    // 4. Positive mutations + rev monotonicity + workspace isolation on /workspace-settings.
    const ws1 = await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: true, rev: 3, at: 5000 } });
    assert.equal(ws1.status, 200, ws1.text);
    assert.deepEqual(ws1.json?.workspaceSettings, { agyFileInput: true, rev: 3, at: 5000 });
    // Stale rev (2 < 3) must not overwrite newer rev 3.
    const wsStale = await ask(owner, "PUT", "/workspace-settings", { workspaceSettings: { agyFileInput: false, rev: 2, at: 4000 } });
    assert.equal(wsStale.status, 200, wsStale.text);
    assert.deepEqual(wsStale.json?.workspaceSettings, { agyFileInput: true, rev: 3, at: 5000 });
    // Joined workspace w2 remains independent (still null).
    const w2Ws = await ask(w2Owner, "GET", "/workspace-settings");
    assert.equal(w2Ws.status, 200, w2Ws.text);
    assert.equal(w2Ws.json?.workspaceSettings, null);

    // 5. Positive mutations for /tools/access, /search/settings, /auto-chats, /archiving.
    const tSet = await ask(owner, "PUT", "/tools/access", { access: "read" });
    assert.equal(tSet.status, 200, tSet.text);
    assert.equal(tSet.json?.access, "read");

    const sSet = await ask(owner, "PUT", "/search/settings", { personal: true });
    assert.equal(sSet.status, 200, sSet.text);
    assert.equal(sSet.json?.personal, true);

    const acSet = await ask(owner, "PUT", "/auto-chats", { enabled: true });
    assert.equal(acSet.status, 200, acSet.text);
    assert.equal(acSet.json?.autoChats?.enabled, true, acSet.text);
    assert.equal(acSet.json?.autoChats?.canEdit, true, acSet.text);

    const archSet = await ask(owner, "PUT", "/archiving", { days: 21, slackDays: 10, reviewed: true });
    assert.equal(archSet.status, 200, archSet.text);
    assert.equal(archSet.json?.archiving?.days, 21, archSet.text);
    assert.equal(archSet.json?.archiving?.slackDays, 10, archSet.text);
    assert.equal(archSet.json?.archiving?.reviewed, true, archSet.text);

    // 6. Restart station and verify every setting persisted.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    station = await launch(a.data, a.app, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner2.helloReply.ok);

    assert.deepEqual((await ask(owner2, "GET", "/workspace-settings")).json?.workspaceSettings, { agyFileInput: true, rev: 3, at: 5000 });
    assert.equal((await ask(owner2, "GET", "/tools/access")).json?.access, "read");
    const ov = await ask(owner2, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.equal(ov.json?.autoChats?.enabled, true, ov.text);
    assert.equal(ov.json?.archiving?.days, 21, ov.text);
    assert.equal(ov.json?.archiving?.slackDays, 10, ov.text);
    assert.equal(ov.json?.archiving?.reviewed, true, ov.text);
    assert.equal(ov.json?.search?.personal, true, ov.text);
    const cfg = readJson(join(a.data, "config.json"));
    assert.equal(cfg?.search?.personal, true);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
