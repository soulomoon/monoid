// What one changed file plans (scripts/plan.sh), for the paths the pure-Pion app is built and tested from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const plan = (file: string, env: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(
    execFileSync("bash", ["scripts/plan.sh"], { input: `${file}\n`, encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/branch", GITHUB_EVENT_NAME: "push", ...env } })
      .trim().split("\n").map((l) => l.split("=", 2) as [string, string]),
  );

test("the queue reruns Linux checks and adds platform checks without changing the station release", () => {
  const files = [
    ".github/workflows/pipeline.yml", "client/shell/src/lib.rs", "station/native/helper/main.swift",
    "station/test/runner-windows.test.ts", "cloud/test/install-windows.test.ts", "client/core-ts/src/core.ts",
  ].join("\n");
  const pr = plan(files, { GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" });
  const queue = plan(files, { GITHUB_EVENT_NAME: "merge_group", GITHUB_REF: "refs/heads/gh-readonly-queue/main/pr-1" });
  for (const flag of ["check_mac", "station_host_macos", "mac_build_macos", "release_smoke", "windows_natives", "launcher_windows", "station_windows_test", "win_installer_test"]) {
    assert.equal(pr[flag], "false", flag);
    assert.equal(queue[flag], "true", flag);
  }
  for (const flag of ["station_host_sessions", "check_rust", "station_tests", "core_tests", "pion_scale", "cold_start", "side_core"]) {
    assert.equal(pr[flag], "true", flag);
    assert.equal(queue[flag], "true", flag);
  }
  assert.equal(queue.check_rust_matrix, pr.check_rust_matrix);
  assert.ok(JSON.parse(queue.check_rust_matrix!).include.length > 0);
  const main = plan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "push" });
  const manual = plan(files, { GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: "workflow_dispatch" });
  for (const flag of ["station_host_sessions", "station_host_macos"]) {
    assert.equal(main[flag], "false", flag);
    assert.equal(manual[flag], "true", flag);
  }
  for (const p of [pr, queue, main, manual]) assert.equal(p.station, "true");
});

test("the APK's packer and the tools it is built with release Android's beta", () => {
  for (const f of ["pion/tools/apptools/packages/apk/src/build.pion", "pion/tools/apptools/packages/apk/src/sys.pion", "pion/tools/apptools/pion.toml", "pion/tools/apptools/pion.lock"]) {
    assert.equal(plan(f).android_beta, "true", f);
  }
});

test("the iOS app's own files run the Mac's checks", () => {
  assert.equal(plan("pion/app/ios/Info.plist").check_mac, "true");
});

test("the usage fixture the core writes runs the core's tests", () => {
  assert.equal(plan("pion/app/packages/settings/src/usage_real.pion").core_tests, "true");
  // (and the real-size values real-size-app.ts holds to what the core sends)
  assert.equal(plan("pion/app/packages/sfrealsize/src/00_init_order.pion").core_tests, "true");
  assert.equal(plan("pion/app/packages/sfrealsize/src/v_workspace.pion").core_tests, "true");
});

test("the app's and the core's sources cold start them together on a branch", () => {
  assert.equal(plan("pion/app/packages/sfbase/src/sign_in.pion").cold_start, "true");
  assert.equal(plan("client/core-ts/src/core.ts").cold_start, "true");
  assert.equal(plan("pion/app/scripts/cold-start-web.mjs").cold_start, "true");
  assert.equal(plan("pion/client-core/packages/sync/src/client.pion").cold_start, "true");
  assert.equal(plan("pion/client-core/pion.toml").cold_start, "true");
  assert.equal(plan("pion/client-core/pion.lock").cold_start, "true");
  assert.equal(plan("pion/client-core/test/parity-stateful.test.mjs").cold_start, "false");
  assert.equal(plan("docs/development.md").cold_start, "false");
});

test("the core's end to end runs run on a branch", () => {
  assert.equal(plan("client/core-ts/e2e/locks.ts").side_core, "true");
  assert.equal(plan("scripts/e2e-local.sh").side_core, "true");
});

test("station host inputs select the Mac jobs and Linux session tests together on a branch", () => {
  assert.equal(plan("scripts/station-host-macos-cleanup.sh").station_host_macos, "true");
  const check = (path: string, expected: string) => {
    const p = plan(`pion/station-host/${path}`);
    assert.equal(p.station_host_macos, expected, path);
    assert.equal(p.station_host_sessions, expected, path);
  };
  for (const path of [
    "tests/e2e/peer-pool-live.test.ts",
    "tests/blackbox/example.test.ts",
    "tests/ci-tap-suites.json",
    "tests/run-node-http-blackbox.mjs",
    "e2e/blackbox-suites.json",
    "scripts/parity_audit.py",
  ]) check(path, "false");
  for (const path of [
    "host_sessions/src/member_reads.pion",
    "host_upkeep/tests/integration.mjs",
    "scripts/build.sh",
    "pion.toml",
    "pion.lock",
    "tests/hub_rig/src/main.pion",
    "tests/runtime/src/main.pion",
    "tests/streams/src/main.pion",
  ]) check(path, "true");
});

test("the station host's Windows tests alone run them on Windows, releasing no station", () => {
  for (const f of [
    "station/test/runner-windows.test.ts",
    "station/test/terminals.test.ts",
    "station/test/job-cli.test.ts",
    "station/test/windows-handoff.test.ts",
    "station/test/remote-windows-paths.test.ts",
    "station/test/ui-live.test.ts",
    "pion/station-host/tests/windows_lifecycle.mjs",
    "pion/station-host/host_upkeep/native/command_win_test.c",
    "pion/station-host/host_upkeep/native/memory_watch_win_test.c",
    "pion/station-host/host_runtime/native/tree_win_test.c",
    "pion/station-host/host_main/native/identity_win_test.c",
  ]) {
    const p = plan(f);
    assert.equal(p.station_windows_test, "true", f);
    assert.equal(p.station, "false", f);
  }
  assert.equal(plan("pion/station-host/tests/lifecycle.mjs").station_windows_test, "false");
  assert.equal(plan("station/test/runner.test.ts").station_windows_test, "false");
});

test("the web beta includes changes to the static build, the packer and its file list", () => {
  assert.equal(plan("cloud/build-static.ts").parts, "web-beta admin preview");
  assert.equal(plan("cloud/pack-web.ts").parts, "web-beta");
  assert.equal(plan("cloud/src/web-assets.ts").parts, "web-beta");
  // (the console's Worker: its own, which the API's deploy does not carry)
  assert.equal(plan("cloud/src/admin-web.ts").parts, "admin");
  assert.equal(plan("cloud/src/admin-web.ts").api, "false");
});

test("changes to the SQLite WASM build or its hosts run the Pion scale gate on branches", () => {
  for (const file of [
    "client/core-ts/pnpm-lock.yaml",
    "client/core-ts/package.json",
    "client/core-ts/src/hosts/sql-meter.ts",
    "client/core-ts/src/hosts/wasm-sql.ts",
    "web/src/core/sql-meter.ts",
    "web/src/core/wasm-sql.ts",
    "pion/client-core/test/chat-counts-scale.ts",
  ]) {
    assert.equal(plan(file).pion_scale, "true", file);
    assert.equal(plan(file, { GITHUB_REF: "refs/heads/main" }).pion_scale, "false", file);
  }
  assert.equal(plan("client/core-ts/src/core.ts").pion_scale, "false");
});

test("shared client helpers cold start the app only on branches and do not select side-core", () => {
  for (const file of ["base64", "calendar", "format", "json", "whitespace"]) {
    const path = `client/${file}.ts`;
    const branch = plan(path);
    assert.equal(branch.cold_start, "true", path);
    assert.equal(branch.side_core, "false", path);
    assert.equal(plan(path, { GITHUB_REF: "refs/heads/main" }).cold_start, "false", path);
  }
  for (const path of ["client/format.tsx", "client/x/json.ts", "client/other.ts"]) assert.equal(plan(path).cold_start, "false", path);
});
