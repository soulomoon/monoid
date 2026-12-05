// What one changed file plans (scripts/plan.sh), for the paths the pure-Pion app is built and tested from.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const plan = (file: string, env: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(
    execFileSync("bash", ["scripts/plan.sh"], { input: `${file}\n`, encoding: "utf8", env: { ...process.env, GITHUB_REF: "refs/heads/branch", ...env } })
      .trim().split("\n").map((l) => l.split("=", 2) as [string, string]),
  );

test("the APK's packer and the tools it is built with release Android's beta", () => {
  for (const f of ["pion/app/tools/apk/main.mbt", "pion/app/tools/sys/sys.mbt", "pion/app/tools/rjson/rjson.mbt", "pion/app/tools/moon.mod"]) {
    assert.equal(plan(f).android_beta, "true", f);
  }
});

test("the iOS app's own files run the Mac's checks", () => {
  assert.equal(plan("pion/app/ios/Info.plist").check_mac, "true");
});

test("the usage fixture the core writes runs the core's tests", () => {
  assert.equal(plan("pion/app/packages/settings/src/usage_real.pion").core_tests, "true");
  // (and the real-size values real-size-app.test.ts holds to what the core sends)
  assert.equal(plan("pion/app/packages/sfrealsize/src/00_init_order.pion").core_tests, "true");
  assert.equal(plan("pion/app/packages/sfrealsize/src/v_workspace.pion").core_tests, "true");
});

test("the app's and the core's sources cold start them together on a branch", () => {
  assert.equal(plan("pion/app/packages/sfbase/src/sign_in.pion").cold_start, "true");
  assert.equal(plan("client/core-ts/src/core.ts").cold_start, "true");
  assert.equal(plan("pion/app/scripts/cold-start-web.mjs").cold_start, "true");
  assert.equal(plan("docs/development.md").cold_start, "false");
});

test("the core's end to end runs run on a branch", () => {
  assert.equal(plan("client/core-ts/e2e/locks.ts").side_core, "true");
  assert.equal(plan("scripts/e2e-local.sh").side_core, "true");
});

test("the station host's Windows tests alone run them on Windows, releasing no station", () => {
  for (const f of ["pion/station-host/tests/windows_lifecycle.mjs", "pion/station-host/host_upkeep/native/command_win_test.c", "pion/station-host/host_runtime/native/tree_win_test.c", "pion/station-host/host_main/native/identity_win_test.c"]) {
    const p = plan(f);
    assert.equal(p.station_windows_test, "true", f);
    assert.equal(p.station, "false", f);
  }
  assert.equal(plan("pion/station-host/tests/lifecycle.mjs").station_windows_test, "false");
});
