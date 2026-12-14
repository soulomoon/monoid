// Black-box HTTP member-door parity tests (Batch 9A): POST /updates/* routes
// (corresponds to station/test/updates-routes.test.ts: POST /updates/check, /updates/channel,
// /updates/auto, /updates/wait, /updates: manager-only 403 RBAC, invalid JSON/channel/on/id/repair
// 400 validation, config.json persistence of updateChannel & autoUpdate, and overview projection)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { KEY, feedOf, nextRelease, programBytes, withDeltas } from "../../../../station/test/release-fakes.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binary, stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /updates/{check,channel,auto,wait,} enforces RBAC, validation & config persistence", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "custom", name: "ACP fixture", runtime: "acp", home: "homes/custom", access: { kind: "env" }, acp: { command: "unused-harness", args: ["local-fixture-arg"] }, env: { LOCAL_FIXTURE_ENV: "value" } },
    ],
  });
  // Place app inside data/app with BUILD and CHANNEL so station_note() recognizes an installed station.
  const installedApp = join(a.data, "app");
  mkdirSync(installedApp, { recursive: true });
  writeFileSync(join(installedApp, "BUILD"), "1300\n");
  writeFileSync(join(installedApp, "CHANNEL"), "beta\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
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
  const eps = [await bound(), await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "u-a", email: "a@example.com" }));
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    const joined = await openAdminConn(eps[4]!, a.id, at, signMemberJwt("w2", eps[4]!.id(), "admin", { sub: "u-j", email: "j@example.com" }));
    assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown, lang = "en") => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": lang,
        "stillfail-runtimes": "claude,codex,dsh,grok,cursor,devin,hermes,agy,pi,copilot,kiro,fx,acp",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const stationOf = (lines: any) => (Array.isArray(lines) ? lines.find((v: any) => v?.id === "station") : undefined);

    const acpOverview = await ask(admin, "GET", "/overview");
    assert.equal(acpOverview.status, 200, acpOverview.text);
    assert.equal(acpOverview.json.canManageAcp, true);
    assert.equal((await ask(member, "GET", "/overview")).json.canManageAcp, false);
    assert.deepEqual(acpOverview.json.updates.find((line: { id: string }) => line.id === "acp"), {
      id: "acp", name: "ACP", installed: true, version: null, latest: null, newer: false, updatable: false, uninstallable: false, state: "idle",
    });
    const acp = { runtime: "acp", access: { kind: "env" }, acp: { command: "unused-harness", args: [] } };
    assert.equal((await ask(member, "POST", "/profiles", acp)).status, 403);
    assert.equal((await ask(admin, "POST", "/profiles", { ...acp, env: { node_options: "--version" } })).status, 400);
    const joinedOverview = await ask(joined, "GET", "/overview");
    assert.equal(joinedOverview.status, 200, joinedOverview.text);
    assert.equal(joinedOverview.json.canManageAcp, false);
    assert.equal(joinedOverview.json.profiles.some((p: { id: string }) => p.id === "custom"), false);
    assert.ok(!joinedOverview.text.includes("local-fixture-arg") && !joinedOverview.text.includes("LOCAL_FIXTURE_ENV"));
    for (const [method, path, payload] of [
      ["PUT", "/profiles/custom", { enabled: false }],
      ["PUT", "/profiles/custom", { withheld: ["w1"] }],
      ["PUT", "/profiles/custom", { name: "changed" }],
      ["POST", "/profiles/custom/check", { byPerson: true }],
      ["POST", "/profiles/custom/check", {}],
    ] as const) {
      const refused = await ask(joined, method, path, payload);
      assert.equal(refused.status, 403, refused.text);
      assert.equal(refused.json.errorCode?.key, "station.profile.acpManagersOnly");
    }
    assert.notEqual((await ask(joined, "POST", "/sessions", { runtime: "acp", profile: "custom" })).status, 200);

    // 1. Member and read-only viewer are refused 403 on all /updates/* routes.
    for (const nonMgr of [member, viewer]) {
      assert.equal((await ask(nonMgr, "POST", "/updates/check", {})).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/channel", { channel: "stable" })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/auto", { on: true })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates/wait", { wait: null })).status, 403);
      assert.equal((await ask(nonMgr, "POST", "/updates", { id: "codex", repair: true })).status, 403);
    }
    // (in the words of the device's language)
    const zh = async (c: typeof owner, path: string, body: unknown) => {
      const r = await ask(c, "POST", path, body, "zh");
      return [r.status, r.json];
    };
    assert.deepEqual(await zh(member, "/updates/channel", { channel: "stable" }), [403, { error: "只有 workspace 的 owner 或管理员能更新 station 和它的运行时" }]);

    // 2. POST /updates/check returns station + all 12 runtime lines, with beta channel from app/CHANNEL.
    const chk = await ask(owner, "POST", "/updates/check", {});
    assert.equal(chk.status, 200, chk.text);
    assert.ok(Array.isArray(chk.json), chk.text);
    assert.deepEqual(
      chk.json.map((l: any) => l.id),
      ["station", "claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx"],
    );
    assert.equal((await ask(admin, "POST", "/updates", { id: "acp" })).status, 400);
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
    assert.deepEqual(await zh(admin, "/updates/channel", { channel: "nightly" }), [400, { error: "channel 必须是 stable 或 beta" }]);
    assert.deepEqual(await zh(admin, "/updates/channel", "{"), [400, { error: "invalid JSON" }]);
    assert.equal(stationOf((await ask(owner, "POST", "/updates/check", {})).json)?.channel, "stable", "the station's own view on it");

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
    assert.deepEqual(await zh(admin, "/updates/auto", { on: "yes" }), [400, { error: "on 必须是 true 或 false" }]);
    assert.equal(stationOf((await ask(owner, "POST", "/updates/check", {})).json)?.auto, false, "the station's own view off");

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
    assert.deepEqual(await zh(owner, "/updates", { id: "nope" }), [400, { error: "不存在 nope" }]);
    assert.deepEqual(await zh(owner, "/updates", {}), [400, { error: "不存在 " }]);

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
    assert.equal(readFileSync(ansPath, "utf8"), "error Unknown channel nightly\n");
    assert.equal(readJson(join(a.data, "config.json"))?.updateChannel, "beta");
    assert.equal(stationOf((await ask(owner, "POST", "/updates/check", {})).json)?.channel, "beta", "read on the channel it took");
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
    // How the feed answers: as it is, with a 404, or with a page that is no JSON.
    let feedMode: "ok" | "404" | "html" = "ok";
    const feedServer = createServer((req, res) => {
      if ((req.url === "/releases/station.json" || req.url === "/releases/station-beta.json") && feedMode === "404") {
        res.writeHead(404).end("gone");
        return;
      }
      if ((req.url === "/releases/station.json" || req.url === "/releases/station-beta.json") && feedMode === "html") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>not a feed</html>");
        return;
      }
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
      // A feed that fails: its status, a body that is no JSON (the code beside the words as they were), none for a back
      // asked while the station runs a local OVERRIDE (a code Node, which goes back as it is, does not have).
      feedMode = "404";
      const f404 = await ask2("/updates", { id: "station" });
      assert.equal(f404.status, 400, f404.text);
      assert.deepEqual(f404.json, { error: `${feedOrigin}/releases/station.json: 404`, errorCode: { key: "station.refused.update.feedStatus", args: { status: 404 } } });
      const b404 = await ask2("/updates", { id: "station", to: "0.1.1200" });
      assert.equal(b404.status, 400, b404.text);
      assert.deepEqual(b404.json, { error: "release download failed or did not match its signed size and SHA-256", errorCode: { key: "station.refused.update.feedStatus", args: { status: 404 } } });
      feedMode = "html";
      const fHtml = await ask2("/updates", { id: "station" });
      assert.equal(fHtml.status, 400, fHtml.text);
      assert.deepEqual(Object.keys(fHtml.json), ["error", "errorCode"]);
      assert.match(fHtml.json.error, /^invalid feed JSON: /);
      assert.deepEqual(fHtml.json.errorCode, { key: "station.refused.update.feedInvalid" });
      const bHtml = await ask2("/updates", { id: "station", to: "0.1.1200" });
      assert.equal(bHtml.status, 400, bHtml.text);
      assert.deepEqual(bHtml.json, { error: "invalid station release feed", errorCode: { key: "station.refused.update.feedInvalid" } });
      feedMode = "ok";
      writeFileSync(join(app2, "OVERRIDE"), JSON.stringify({ kind: "overlay", baseVersion: "0.1.1200", baseBuild: 1200, baseCommit: "deadbeef1234", replacedAt: Date.now(), note: "local-patch-test" }));
      const back = await ask2("/updates", { id: "station", to: "0.1.1200" });
      rmSync(join(app2, "OVERRIDE"), { force: true });
      assert.equal(back.status, 400, back.text);
      assert.deepEqual(back.json, { error: "remove the local OVERRIDE before rolling back", errorCode: { key: "station.refused.update.localOverride" } });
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

// `stillfail-station channel` of the binary itself (channel.ts `channelCommand`, `setChannel`): beside no station, a
// station from before that takes no ask, and a stand-in station process (a launcher's name, SIGHUP taken) that answers
// the ask, refuses it, or never answers.

test("blackbox CLI: `channel` says the channel, sets it in the config or asks the running station, never writing over a broken config", { skip, timeout: 60000 }, async () => {
  const run = (dir: string, ...args: string[]) => {
    const r = spawnSync(binary!, ["channel", ...args, "--data", dir], { env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: tmpdir() }, encoding: "utf8", timeout: 30000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  // (a refusal's words with its code, so a red run says why)
  const said0 = (r: { code: number | null; err: string }): [number | null, number, string] => [r.code, 0, `its stderr: ${JSON.stringify(r.err)}`];
  const runAsync = (dir: string, ...args: string[]) => new Promise<{ code: number | null; err: string }>((resolve) => {
    const c = spawn(binary!, ["channel", ...args, "--data", dir], { env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: tmpdir() }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    c.stderr!.on("data", (d) => (err += d));
    c.on("exit", (code) => resolve({ code, err }));
  });
  // A process the CLI takes for a launcher (its executable's name), answering asks as a station would. Given once its
  // trap is set (it says so in `ready`): a HUP before that would end it as a launcher gone, not one that answers.
  const launcherOf = async (dir: string, onHup: string) => {
    const bin = fresh("launcher");
    copyFileSync("/bin/sh", join(bin, "stillfail-station"));
    chmodSync(join(bin, "stillfail-station"), 0o755);
    const child = spawn(join(bin, "stillfail-station"), ["-c", `trap '${onHup}' HUP; : > ready; while :; do sleep 0.05 & wait $!; done`], { cwd: join(dir, "run"), stdio: "ignore", detached: true });
    writeFileSync(join(dir, "run", "station.json"), JSON.stringify({ pid: child.pid, drain: 1, channel: 1 }));
    await given("the launcher's trap set", () => existsSync(join(dir, "run", "ready")));
    return child;
  };

  // Its channel said, set first when named; one not a channel refused, two named a usage.
  const said = fresh("said");
  mkdirSync(join(said, "app"));
  writeFileSync(join(said, "app", "CHANNEL"), "beta\n");
  assert.deepEqual(run(said, "--app", join(said, "app")), { code: 0, out: "beta\n", err: "" });
  assert.deepEqual(run(said, "stable", "--app", join(said, "app")), { code: 0, out: "stable\n", err: "" });
  const bad = run(said, "nightly", "--app", join(said, "app"));
  assert.deepEqual([bad.code, bad.err], [1, "Error: channel 必须是 stable 或 beta，不是 nightly\n"]);
  assert.equal(run(said, "a", "b").code, 2);
  assert.equal(readJson(join(said, "config.json"))?.updateChannel, "stable");

  // With no station running it is written in the config; beside a station from before that takes no ask, too.
  const none = fresh("none");
  assert.equal(...said0(run(none, "beta")));
  assert.equal(readJson(join(none, "config.json"))?.updateChannel, "beta");
  mkdirSync(join(none, "run"), { recursive: true });
  writeFileSync(join(none, "run", "station.json"), JSON.stringify({ pid: process.pid, drain: 1 }));
  assert.equal(...said0(run(none, "stable")));
  assert.equal(readJson(join(none, "config.json"))?.updateChannel, "stable");
  // A broken config is not written over.
  writeFileSync(join(none, "config.json"), "{ broken");
  assert.notEqual(run(none, "beta").code, 0);
  assert.equal(readFileSync(join(none, "config.json"), "utf8"), "{ broken");

  // A station that never answers: the channel its config already says is not asked; another is, and refused unanswered
  // (asked first: it waits the CLI's whole deadline while the rest goes on).
  const mute = fresh("mute");
  mkdirSync(join(mute, "run"), { recursive: true });
  writeFileSync(join(mute, "config.json"), JSON.stringify({ updateChannel: "beta" }));
  const muted = await launcherOf(mute, "printf x >> heard");
  const unanswered = (async () => {
    assert.equal(...said0(run(mute, "beta")));
    assert.ok(!existsSync(join(mute, "run", "channel-ask")), "nothing asked");
    assert.ok(!existsSync(join(mute, "run", "heard")), "not signalled");
    return runAsync(mute, "stable");
  })();

  // A running station is asked and keeps the channel itself; what it says when it cannot is the CLI's error.
  const asked = fresh("asked");
  mkdirSync(join(asked, "run"), { recursive: true });
  // (its answer written aside and moved in, as a station writes it: updates.ts `answerChannelAsk`, host_main
  // commands.pion; a shell's `>` makes it empty first, an answer the CLI could read before its words are in)
  const answering = await launcherOf(asked, 'c=$(cat channel-ask); rm -f channel-ask; printf "%s\\n" "$c" >> asked; if [ "$c" = stable ]; then printf "error 不行\\n" > channel-answer.part; else printf "ok %s\\n" "$c" > channel-answer.part; fi; mv channel-answer.part channel-answer');
  try {
    const kept = run(asked, "beta");
    assert.deepEqual([kept.code, kept.err], [0, ""], "the running station keeps it");
    assert.equal(readFileSync(join(asked, "run", "asked"), "utf8"), "beta\n");
    assert.ok(!existsSync(join(asked, "config.json")), "the running station keeps it, not this");
    assert.ok(!existsSync(join(asked, "run", "channel-ask")) && !existsSync(join(asked, "run", "channel-answer")));
    const refused = run(asked, "stable");
    assert.deepEqual([refused.code, refused.err], [1, "Error: 不行\n"]);

    const late = await unanswered;
    assert.equal(late.code, 1, late.err);
    assert.ok(existsSync(join(mute, "run", "heard")), "the other channel asked");
    assert.ok(!existsSync(join(mute, "run", "channel-ask")), "an ask unanswered taken back");
  } finally {
    // (its group whole: the `sleep` it waits on too)
    for (const c of [answering, muted]) {
      const gone = new Promise((r) => c.once("exit", r));
      try { process.kill(-c.pid!, "SIGKILL"); } catch {}
      await gone;
    }
  }
});
