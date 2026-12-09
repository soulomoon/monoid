// Black-box HTTP member-door parity tests (Batch 6D): override-replace.test.ts
// (GET /overview station update override metadata, POST /updates/auto RBAC & refusal while overridden,
// restoreAuto clearing on disable, and POST /updates/wait set/clear with forOverride persistence)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: OVERRIDE exposes metadata in GET /overview, refuses POST /updates/auto enable, clears restoreAuto, and supports /updates/wait", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // Place app at <data>/app so station_note considers it an installer-managed station.
  const appDir = join(a.data, "app");
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, "BUILD"), "1200\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };

  // Phase 1 (Positive control without OVERRIDE): POST /updates/auto { on: true } succeeds for owner, 403 for member/viewer.
  let station = await launch(a.data, appDir, env);
  let eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening (phase 1)", () => station.meshPort(), station.err);
    await given("online (phase 1)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-mem", email: "member@example.com" }));
    assert.ok(owner.helloReply.ok && member.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    assert.equal((await ask(member, "POST", "/updates/auto", { on: true })).status, 403, "non-manager must get 403");
    const autoOn = await ask(owner, "POST", "/updates/auto", { on: true });
    assert.equal(autoOn.status, 200, autoOn.text);
    const ov1 = await ask(owner, "GET", "/overview");
    assert.equal(ov1.status, 200, ov1.text);
    const st1 = (ov1.json.updates as any[]).find((u) => u.id === "station");
    assert.ok(st1, ov1.text);
    assert.equal(st1.overridden, undefined);
    assert.equal(st1.auto, true);

    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();

    // Phase 2: Write OVERRIDE + autoUpdateWhen.restoreAuto=true into config.json and relaunch.
    writeFileSync(join(appDir, "OVERRIDE"), JSON.stringify({
      kind: "overlay",
      baseVersion: "0.1.1200",
      baseBuild: 1200,
      baseCommit: "deadbeef1234",
      replacedAt: Date.now(),
      note: "local-patch-test",
    }));
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    cfg.autoUpdate = false;
    cfg.autoUpdateWhen = { wait: ["pr:9999"], restoreAuto: true, forOverride: true, setAt: Date.now() };
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));

    station = await launch(a.data, appDir, env);
    eps = [await bound()];
    const port2 = await given("mesh listening (phase 2)", () => station.meshPort(), station.err);
    await given("online (phase 2)", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner2 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner2.helloReply.ok);

    const ov2 = await ask(owner2, "GET", "/overview");
    assert.equal(ov2.status, 200, ov2.text);
    const st2 = (ov2.json.updates as any[]).find((u) => u.id === "station");
    assert.ok(st2, ov2.text);
    assert.equal(st2.overridden, true);
    assert.equal(st2.overrideBase, "0.1.1200");
    assert.equal(st2.overrideKind, "overlay");
    assert.equal(st2.overrideNote, "local-patch-test");

    // Enabling autoUpdate while overridden must be refused with 400.
    const refused = await ask(owner2, "POST", "/updates/auto", { on: true });
    assert.equal(refused.status, 400, refused.text);

    // Disabling autoUpdate while overridden succeeds and clears restoreAuto in config.json.
    const disabled = await ask(owner2, "POST", "/updates/auto", { on: false });
    assert.equal(disabled.status, 200, disabled.text);
    const cfgAfterDisable = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfgAfterDisable.autoUpdateWhen?.restoreAuto, false, JSON.stringify(cfgAfterDisable.autoUpdateWhen));

    // POST /updates/wait updates wait conditions and null clears them.
    const setWait = await ask(owner2, "POST", "/updates/wait", { wait: ["pr:10477", "fix:FB-1"] });
    assert.equal(setWait.status, 200, setWait.text);
    const cfgAfterWait = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.deepEqual(cfgAfterWait.autoUpdateWhen?.wait, [{ kind: "pr", value: 10477 }, { kind: "fix", value: 1 }]);
    assert.equal(cfgAfterWait.autoUpdateWhen?.forOverride, true);

    const clearWait = await ask(owner2, "POST", "/updates/wait", { wait: null });
    assert.equal(clearWait.status, 200, clearWait.text);
    const cfgAfterClear = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfgAfterClear.autoUpdateWhen, undefined);

    // Phase 3 (override-replace.test.ts:258-266): removing OVERRIDE and relaunching reconciles forOverride wait -> clears autoUpdateWhen & restores autoUpdate=true.
    await Promise.all(eps.map((e) => e.close()));
    eps = [];
    await station.stop();
    rmSync(join(appDir, "OVERRIDE"), { force: true });
    writeFileSync(join(appDir, "BUILD"), "1205\n");
    const cfgPreRec = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    cfgPreRec.autoUpdate = false;
    cfgPreRec.autoUpdateWhen = { wait: [{ kind: "pr", value: 8270 }], restoreAuto: true, forOverride: true, setAt: Date.now() };
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfgPreRec));
    station = await launch(a.data, appDir, env);
    eps = [await bound()];
    const port3 = await given("mesh listening (phase 3)", () => station.meshPort(), station.err);
    await given("reconciled autoUpdate=true", () => {
      const c = readJson(join(a.data, "config.json"));
      return c?.autoUpdate === true && c?.autoUpdateWhen === undefined;
    }, station.err);
    const owner3 = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port3}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const ov3 = await ask(owner3, "GET", "/overview");
    assert.equal(ov3.status, 200, ov3.text);
    const st3 = (ov3.json.updates as any[]).find((u) => u.id === "station");
    assert.equal(st3?.overridden, undefined, "overridden cleared after returning to official");

    // Phase 4 (override-replace.test.ts:273-424): POSIX bin/stillfail shell wrapper consecutive replace, SIGUSR2 handoff rollback, --wait exit 2, and --revert against real stillfail-station-pion.
    if (process.platform !== "win32") {
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
      const binSrc = join(repoRoot, "bin", "stillfail");
      const cliSrc = (() => {
        const fromEnv = process.env.STILLFAIL_CLI?.trim() ?? "";
        if (fromEnv && existsSync(fromEnv)) return fromEnv;
        const resolved = execFileSync(process.execPath, [join(repoRoot, "scripts", "native.ts"), "file", "cli"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim().split(/\r?\n/).at(-1)?.trim() ?? "";
        assert.ok(resolved && existsSync(resolved), "STILLFAIL_CLI names the station's stillfail-cli (node scripts/native.ts run cli -- …)");
        return resolved;
      })();
      const shDir = fresh("replace-cli");
      const shData = join(shDir, "data");
      const shApp = join(shData, "app");
      mkdirSync(join(shApp, "bin"), { recursive: true });
      mkdirSync(join(shApp, "station"), { recursive: true });
      mkdirSync(join(shData, "run"), { recursive: true });
      writeFileSync(join(shApp, "bin", "stillfail"), readFileSync(binSrc));
      chmodSync(join(shApp, "bin", "stillfail"), 0o755);
      copyFileSync(cliSrc, join(shApp, "station", "stillfail-cli"));
      chmodSync(join(shApp, "station", "stillfail-cli"), 0o755);
      writeFileSync(join(shApp, "BUILD"), "11120\n");
      writeFileSync(join(shApp, "VERSION"), "origcommit123456\n");
      writeFileSync(join(shApp, "CHANNEL"), "beta\n");
      writeFileSync(join(shApp, "station", "main.js"), "// original\n");
      writeFileSync(join(shData, "config.json"), JSON.stringify({ autoUpdate: true, language: "en" }));
      const shEnv = { ...process.env, STILLFAIL_CLI: "", STILLFAIL_DATA: shData, STILLFAIL_STATION_BIN: process.env.STILLFAIL_MB_STATION_BIN! };

      // 4a. Overlay replace #1 with --main & --until-pr.
      const patch1 = join(shDir, "patch1.js");
      writeFileSync(patch1, "// patch1\n");
      execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--main", patch1, "--until-pr", "8270", "--note", "hotfix 1"], { env: shEnv });
      assert.equal(readFileSync(join(shApp, "station", "main.js"), "utf8"), "// patch1\n");
      assert.ok(existsSync(join(shData, "app.before-replace")), "official backup saved");
      const ov1 = JSON.parse(readFileSync(join(shApp, "OVERRIDE"), "utf8"));
      assert.equal(ov1.baseVersion, "0.1.11120");
      assert.equal(ov1.kind, "overlay");
      const cfg1 = JSON.parse(readFileSync(join(shData, "config.json"), "utf8"));
      assert.equal(cfg1.autoUpdate, false);
      assert.equal(cfg1.autoUpdateWhen.restoreAuto, true);
      assert.equal(cfg1.autoUpdateWhen.forOverride, true);
      assert.deepEqual(cfg1.autoUpdateWhen.wait, [{ kind: "pr", value: 8270 }]);

      // 4b. Consecutive bundle replace #2 preserves first official baseline & app.before-replace.
      const bundle2 = join(shDir, "bundle2");
      mkdirSync(join(bundle2, "bin"), { recursive: true });
      mkdirSync(join(bundle2, "station"), { recursive: true });
      writeFileSync(join(bundle2, "bin", "stillfail"), readFileSync(binSrc));
      chmodSync(join(bundle2, "bin", "stillfail"), 0o755);
      copyFileSync(cliSrc, join(bundle2, "station", "stillfail-cli"));
      chmodSync(join(bundle2, "station", "stillfail-cli"), 0o755);
      writeFileSync(join(bundle2, "BUILD"), "11121\n");
      writeFileSync(join(bundle2, "station", "main.js"), "// bundle2\n");
      execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", bundle2, "--note", "bundle 2"], { env: shEnv });
      assert.equal(readFileSync(join(shApp, "station", "main.js"), "utf8"), "// bundle2\n");
      const ov2 = JSON.parse(readFileSync(join(shApp, "OVERRIDE"), "utf8"));
      assert.equal(ov2.baseVersion, "0.1.11120");
      assert.equal(ov2.kind, "bundle");
      assert.equal(readFileSync(join(shData, "app.before-replace", "station", "main.js"), "utf8"), "// original\n");

      // 4c. SIGUSR2 handoff failure rolls back to bundle2.
      const sleeper = spawn(process.execPath, ["-e", "process.on('SIGUSR2', () => { require('fs').writeFileSync(process.argv[1], 'crash'); }); setInterval(() => {}, 1000);", join(shData, "run", "handoff-failed")], { stdio: "ignore" });
      try {
        writeFileSync(join(shData, "run", "station.json"), JSON.stringify({ pid: sleeper.pid, startedAt: 1000, handoff: 1 }));
        const patch3 = join(shDir, "patch3.js");
        writeFileSync(patch3, "// broken\n");
        let failed = false;
        try {
          execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--main", patch3], {
            env: { ...shEnv, STILLFAIL_REPLACE_ALLOW_PID: "1", STILLFAIL_REPLACE_WAIT: "5", STILLFAIL_REPLACE_POLL: "0.1" },
            stdio: "pipe",
          });
        } catch { failed = true; }
        assert.equal(failed, true, "replace must fail on SIGUSR2 handoff-failed");
        assert.equal(readFileSync(join(shApp, "station", "main.js"), "utf8"), "// bundle2\n", "rolled back to bundle2");
      } finally {
        sleeper.kill("SIGKILL");
        rmSync(join(shData, "run", "station.json"), { force: true });
        rmSync(join(shData, "run", "handoff-failed"), { force: true });
      }

      // 4d. --wait updates conditions, --hold clears wait array, bare --wait exits 2.
      execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--wait", "--until-fix", "FB-555"], { env: shEnv });
      assert.deepEqual(JSON.parse(readFileSync(join(shData, "config.json"), "utf8")).autoUpdateWhen.wait, [{ kind: "fix", value: 555 }]);
      execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--wait", "--hold"], { env: shEnv });
      assert.deepEqual(JSON.parse(readFileSync(join(shData, "config.json"), "utf8")).autoUpdateWhen.wait, []);
      let bareCode: number | null = null;
      try { execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--wait"], { env: shEnv, stdio: "pipe" }); }
      catch (e: any) { bareCode = e?.status ?? null; }
      assert.equal(bareCode, 2, "bare --wait exits 2");

      // 4e. --revert restores official backup and reconciles config.json.
      execFileSync("sh", [join(shApp, "bin", "stillfail"), "replace", "--revert"], { env: shEnv });
      assert.equal(readFileSync(join(shApp, "station", "main.js"), "utf8"), "// original\n");
      assert.equal(existsSync(join(shApp, "OVERRIDE")), false);
      assert.equal(existsSync(join(shData, "app.before-replace")), false);
      const cfgRev = JSON.parse(readFileSync(join(shData, "config.json"), "utf8"));
      assert.equal(cfgRev.autoUpdateWhen, undefined);
      assert.equal(cfgRev.autoUpdate, true);
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
