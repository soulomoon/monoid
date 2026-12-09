// Black-box HTTP member-door parity tests (Batch 9A): POST /updates/* routes
// (corresponds to station/test/updates-routes.test.ts: POST /updates/check, /updates/channel,
// /updates/auto, /updates/wait, /updates: manager-only 403 RBAC, invalid JSON/channel/on/id/repair
// 400 validation, config.json persistence of updateChannel & autoUpdate, and overview projection)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { KEY, feedOf, nextRelease, programBytes, withDeltas } from "../../../../station/test/release-fakes.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /updates/{check,channel,auto,wait,} enforces RBAC, validation & config persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // Place app inside data/app with BUILD and CHANNEL so station_note() recognizes an installed station.
  const installedApp = join(a.data, "app");
  mkdirSync(installedApp, { recursive: true });
  writeFileSync(join(installedApp, "BUILD"), "1300\n");
  writeFileSync(join(installedApp, "CHANNEL"), "beta\n");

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
    npm_config_registry: p.origin,
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, installedApp, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-a", email: "a@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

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

    const stationOf = (lines: any) => (Array.isArray(lines) ? lines.find((v: any) => v?.id === "station") : undefined);

    // 1. Member and read-only viewer are refused 403 on all /updates/* routes.
    for (const nonMgr of [member, viewer]) {
      assert.equal((await ask(nonMgr, "POST", "/updates/check", {})).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/channel", { channel: "stable" })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/auto", { on: true })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/wait", { wait: null })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates", { id: "codex", repair: true })).status, 403);
    }

    // 2. POST /updates/check returns station + all 11 runtime lines, with beta channel from app/CHANNEL.
    const chk = await ask(owner, "POST", "/updates/check", {});
    assert.equal(chk.status, 200, chk.text);
    assert.ok(Array.isArray(chk.json), chk.text);
    assert.deepEqual(
      chk.json.map((l: any) => l.id),
      ["station", "claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro"],
    );
    const stLine = stationOf(chk.json);
    assert.ok(stLine, `missing station line: ${chk.text}`);
    assert.equal(stLine.channel, "beta");
    assert.equal(stLine.auto, false);
    assert.equal(stLine.idleOnly, undefined);
    assert.equal(typeof stLine.checkedAt, "number");

    // 3. Channel validation & update by admin -> persisted in config.json.
    assert.equal((await ask(admin, "POST", "/updates/channel", { channel: "nightly" })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates/channel", "{bad")).status, 400);
    const chOk = await ask(admin, "POST", "/updates/channel", { channel: "stable" });
    assert.equal(chOk.status, 200, chOk.text);
    assert.equal(stationOf(chOk.json)?.channel, "stable");
    assert.equal(readJson(join(a.data, "config.json"))?.updateChannel, "stable");

    // 4. Auto-update validation & toggle on/off -> persisted in config.json.
    assert.equal((await ask(admin, "POST", "/updates/auto", { on: "yes" })).status, 400);
    const autoOn = await ask(admin, "POST", "/updates/auto", { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);
    assert.equal(stationOf(autoOn.json)?.auto, true);
    assert.equal(readJson(join(a.data, "config.json"))?.autoUpdate, true);

    const autoOff = await ask(admin, "POST", "/updates/auto", { on: false });
    assert.equal(autoOff.status, 200, autoOff.text);
    assert.equal(stationOf(autoOff.json)?.auto, false);
    assert.equal(readJson(join(a.data, "config.json"))?.autoUpdate, false);

    // 5. POST /updates/wait validation, valid wait condition array, and clear.
    assert.equal((await ask(admin, "POST", "/updates/wait", { wait: 123 })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates/wait", { wait: [123] })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates/wait", { wait: ["09:00-18:00"] })).status, 400);
    const waitSet = await ask(admin, "POST", "/updates/wait", { wait: ["pr:123", "after:0.1.1300"] });
    assert.equal(waitSet.status, 200, waitSet.text);
    const waitNull = await ask(admin, "POST", "/updates/wait", { wait: null });
    assert.equal(waitNull.status, 200, waitNull.text);

    // 6. POST /updates validation: unknown id, empty id, station repair, undiagnosed codex repair -> 400.
    assert.equal((await ask(owner, "POST", "/updates", { id: "nope" })).status, 400);
    assert.equal((await ask(owner, "POST", "/updates", {})).status, 400);
    assert.equal((await ask(admin, "POST", "/updates", { id: "station", repair: true })).status, 400);
    assert.equal((await ask(admin, "POST", "/updates", { id: "codex", repair: true })).status, 400);

    // 7. Live launcher HUP channel ask: running station answers <data>/run/channel-ask into channel-answer and persists config.json.
    const runDir = join(a.data, "run");
    const askPath = join(runDir, "channel-ask");
    const ansPath = join(runDir, "channel-answer");
    const controlChan = (station.child.stdio as any)[5];
    writeFileSync(askPath, "beta");
    controlChan.write('{"op":"hup"}\n');
    await given("channel-answer beta", () => existsSync(ansPath) && readFileSync(ansPath, "utf8").trim() === "ok beta", station.err);
    assert.equal(readJson(join(a.data, "config.json"))?.updateChannel, "beta");

    writeFileSync(askPath, "nightly");
    controlChan.write('{"op":"hup"}\n');
    await given("channel-answer error", () => existsSync(ansPath) && readFileSync(ansPath, "utf8").startsWith("error "), station.err);
    assert.equal(readJson(join(a.data, "config.json"))?.updateChannel, "beta");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // 8. Gated delta station update: POST /updates returns updating/0 immediately while delta download is held;
  //    releasing delta delivers the verified archive to the bundled install script.
  {
    const a2 = stationDir({
      language: "zh",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const app2 = join(a2.data, "app");
    mkdirSync(join(app2, "bin"), { recursive: true });
    mkdirSync(join(app2, "station"), { recursive: true });
    writeFileSync(join(app2, "BUILD"), "1300\n");
    const installerScript = '#!/bin/sh\nprintf "%s\\n" "${STILLFAIL_ARCHIVE:-}" > "$STILLFAIL_DATA/handed"\nrm -rf "$(dirname "${STILLFAIL_ARCHIVE:-/nowhere/x}")"\n';
    writeFileSync(join(app2, "bin", "install.zh.sh"), installerScript);
    chmodSync(join(app2, "bin", "install.zh.sh"), 0o755);
    writeFileSync(join(app2, "bin", "install.en.sh"), installerScript);
    chmodSync(join(app2, "bin", "install.en.sh"), 0o755);
    writeFileSync(join(app2, "station", "main.js"), programBytes(200_000));
    const release = nextRelease(fresh("rel"), app2, 1310);
    let releaseDelta!: () => void;
    const deltaGate = new Promise<void>((r) => (releaseDelta = r));
    const peers2 = [{ id: a2.id, name: "a2", ips: [] as string[] }];
    const mem2 = { workspace: "w1", workspace_name: "Home", name: "a2", peers: peers2, grant_keys: grantKeys, joined: [], workspaces: [] };
    const feedServer = createServer((req, res) => {
      if (req.url === "/releases/station.json" || req.url === "/releases/station-beta.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(withDeltas(feedOf(1310, release.build), [release.entry(1300)])));
        return;
      }
      if (req.url === "/releases/station/next.delta") {
        void deltaGate.then(() => {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(release.delta);
        });
        return;
      }
      if (req.url?.startsWith("/v1/stations/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(mem2));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => feedServer.listen(0, "127.0.0.1", r));
    const feedOrigin = `http://127.0.0.1:${(feedServer.address() as AddressInfo).port}`;
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...mem2, station: a2.id, origin: feedOrigin, revocations: [] }));

    const st2 = await launch(a2.data, app2, {
      PATH: `${binOf("a-reply")}:/usr/bin:/bin`,
      FAKE_OUT: fresh("out2"),
      FAKE_STATION: "a2",
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_RELEASE_KEYS: KEY.raw,
      npm_config_registry: feedOrigin,
    });
    const ep2 = await bound();
    try {
      const port2 = await given("mesh listening 2", () => st2.meshPort(), st2.err);
      const own2 = await openAdminConn(ep2, a2.id, `127.0.0.1:${port2}`, signMemberJwt("w1", ep2.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(own2.helloReply.ok);
      const ask2 = async (path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const r = await adminRaw(own2.conn, "POST", path, {
          "content-type": "application/json",
          "stillfail-lang": "zh",
          ...(bytes ? { "content-length": String(bytes.length) } : {}),
        }, bytes);
        const text = r.body.toString("utf8");
        return { status: r.status, text, json: JSON.parse(text) };
      };
      const c2 = await ask2("/updates/check", {});
      assert.equal(c2.status, 200, c2.text);
      const u2 = await ask2("/updates", { id: "station" });
      assert.equal(u2.status, 200, u2.text);
      const stLine2 = (u2.json as any[]).find((v: any) => v?.id === "station");
      assert.equal(stLine2?.state, "updating", u2.text);
      assert.equal(stLine2?.percent, 0, u2.text);
      releaseDelta();
      await given("installer received handed archive", () => existsSync(join(a2.data, "handed")) && /stillfail-handed\.[0-9a-f]+\/stillfail\.tar\.gz/.test(readFileSync(join(a2.data, "handed"), "utf8")), st2.err);
    } finally {
      releaseDelta();
      await ep2.close();
      await st2.stop();
      feedServer.closeAllConnections();
      await new Promise<void>((r) => feedServer.close(() => r()));
    }
  }
});
