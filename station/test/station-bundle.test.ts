import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a station release includes every worker built, including workers in new directories", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "station-bundle-"));
  const file = (path: string, content = "fixture") => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    cpSync(fileURLToPath(new URL("../../scripts/station-bundle.sh", import.meta.url)), join(root, "scripts/station-bundle.sh"));
    for (const path of ["bin/stillfail", "bin/stillfail.cmd", "bin/stillfail.ps1", ".node-version", "natives/stillfail-station",
      "natives/stillfail-station-w.exe", "natives/mesh.node", "natives/stillfail-runner", "natives/stillfail-rescue", "natives/stillfail-rescue.exe",
      "natives/stillfail-screen.exe", "natives/stillfail-screen-linux", "natives/agent-desktop.exe", "natives/ghostty-vt.dll",
      "natives/stillfail-pion", "natives/stillfail-pion.exe", "natives/stillfail-station-pion", "natives/stillfail-station-pion.exe", "natives/stillfail-cli", "natives/stillfail-cli.exe",
      "natives/mar", "natives/still.fail Helper.app/Contents/MacOS/helper"]) file(path);
    // A release may run after a different build in the same checkout; its files must not leak into this one.
    file("station/dist/stale/old-worker.js");
    file("mock-bin/node", `#!/bin/sh
set -eu
case "$1" in
  */native.ts) [ "$2" != check-win ] || { printf '%s %s %s %s\\n' "$3" "$4" "$5" "$6" >> "$BUNDLE_TEST_ROOT/check-win.log"; exit 0; }; case "$3" in
    launcher) name=stillfail-station ;; mesh) name=mesh.node ;; runner) name=stillfail-runner ;; rescue) name=stillfail-rescue; case "$4" in win32-*) name=stillfail-rescue.exe ;; esac ;;
    helper) name='still.fail Helper.app' ;; pion-reader) name=stillfail-pion; case "$4" in win32-*) name=stillfail-pion.exe ;; esac ;; station-pion) name=stillfail-station-pion; case "$4" in win32-*) name=stillfail-station-pion.exe ;; esac ;; cli) name=stillfail-cli; case "$4" in win32-*) name=stillfail-cli.exe ;; esac ;; mar) name=mar ;; screen) name=stillfail-screen.exe ;; screen-linux) name=stillfail-screen-linux ;; agent-desktop) name=agent-desktop.exe ;;
    *) exit 1 ;;
  esac; printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name" ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`);
    file("mock-bin/pnpm", `#!/bin/sh
set -eu
for name in main.js pion-rules/rules.wasm future/another-worker.js \\
  skills/example.md dsh-bridge.mjs cursor-bridge.mjs copilot-bridge.mjs sandbox-bridge.mjs colab-sandbox.mjs scrcpy-server linux-portal.py linux-x11.py linux-gamepad.py airplay-worker.py; do
  mkdir -p "dist/$(dirname "$name")"
  printf '%s' "$name" > "dist/$name"
done
`);
    file("mock-bin/git", `#!/bin/sh\nprintf '123\\n'\n`);
    for (const executable of ["node", "pnpm", "git"]) execFileSync("chmod", ["+x", join(root, "mock-bin", executable)]);
    const env: NodeJS.ProcessEnv = { ...process.env, BUNDLE_TEST_ROOT: root, PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}` };
    delete env.STILLFAIL_SIGN_STATION;
    for (const platform of ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
      const win = platform.startsWith("win32-");
      rmSync(join(root, "check-win.log"), { force: true });
      execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), platform], { env });
      const station = join(root, "out/stillfail/station");
      for (const worker of ["future/another-worker.js", "colab-sandbox.mjs", "airplay-worker.py", "pion-rules/rules.wasm"]) {
        assert.equal(readFileSync(join(station, worker), "utf8"), worker, `${platform}: ${worker}`);
      }
      assert.equal(existsSync(join(station, "stale/old-worker.js")), false, `${platform}: nothing left from an earlier build`);
      assert.equal(existsSync(join(station, "linux-portal.py")), platform.startsWith("linux-"));
      assert.equal(existsSync(join(station, "linux-gamepad.py")), platform.startsWith("linux-"));
      assert.equal(existsSync(join(station, "stillfail-screen-linux")), platform.startsWith("linux-"), `${platform}: native Linux screen helper`);
      // Multi-call Pion binary (`stillfail-station-pion`, symlinked as `stillfail-pion` on Unix; Windows resolves `stillfail-station-pion.exe` directly).
      assert.ok(existsSync(join(station, win ? "stillfail-station-pion.exe" : "stillfail-station-pion")), `${platform}: the Pion station`);
      assert.equal(existsSync(join(station, win ? "stillfail-pion.exe" : "stillfail-pion")), !win, `${platform}: Unix symlink, no Windows duplicate`);
      assert.ok(existsSync(join(station, win ? "stillfail-cli.exe" : "stillfail-cli")), `${platform}: stillfail-cli, each job's stillfail-job`);
      assert.equal(existsSync(join(station, "mar")), !win, `${platform}: mar`);
      assert.ok(existsSync(join(root, "out/stillfail/rescue", win ? "stillfail-rescue.exe" : "stillfail-rescue")), `${platform}: the rescue daemon seed`);
      assert.equal(existsSync(join(station, "stillfail-screen.exe")), win, `${platform}: the Windows screen helper`);
      assert.equal(existsSync(join(station, "agent-desktop.exe")), win, `${platform}: agent-desktop`);
      // Windows on ARM64's runner links ghostty-vt.dll (scripts/native.ts withGhosttyVt): beside it
      assert.equal(existsSync(join(station, "ghostty-vt.dll")), platform === "win32-arm64", `${platform}: the runner's ghostty-vt.dll`);
      // every Windows bundle's programs checked for their machine (scripts/native.ts check-win)
      assert.equal(existsSync(join(root, "check-win.log")) ? readFileSync(join(root, "check-win.log"), "utf8") : "", win ? `${join(root, "out/stillfail")} ${platform} --redist agent-desktop.exe\n` : "", `${platform}: check-win`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// scripts/release.sh builds the station once and bundles the platforms side by side (STILLFAIL_STATION_BUILT=1): a
// bundle takes the existing station/dist.
test("a bundle told the station is built reuses station/dist", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "station-bundle-built-"));
  const file = (path: string, content = "fixture") => {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    cpSync(fileURLToPath(new URL("../../scripts/station-bundle.sh", import.meta.url)), join(root, "scripts/station-bundle.sh"));
    for (const path of ["bin/stillfail", ".node-version", "natives/stillfail-station", "natives/mesh.node", "natives/stillfail-runner",
      "natives/stillfail-rescue", "natives/stillfail-pion", "natives/stillfail-station-pion", "natives/stillfail-cli", "natives/mar", "natives/stillfail-screen-linux",
      "station/dist/pion-rules/rules.wasm"]) file(path);
    file("station/dist/main.js", "built before");
    file("mock-bin/node", `#!/bin/sh
set -eu
case "$1" in
  */native.ts) [ "$2" != check-win ] || { printf '%s %s %s %s\\n' "$3" "$4" "$5" "$6" >> "$BUNDLE_TEST_ROOT/check-win.log"; exit 0; }; case "$3" in
    launcher) name=stillfail-station ;; mesh) name=mesh.node ;; runner) name=stillfail-runner ;; rescue) name=stillfail-rescue ;; pion-reader) name=stillfail-pion ;; station-pion) name=stillfail-station-pion ;; cli) name=stillfail-cli ;; mar) name=mar ;;
    screen-linux) name=stillfail-screen-linux ;; *) exit 1 ;;
  esac; printf '%s/natives/%s\\n' "$BUNDLE_TEST_ROOT" "$name" ;;
  */installers.ts) : ;;
  *) exit 1 ;;
esac
`);
    file("mock-bin/pnpm", `#!/bin/sh\necho "station built again" >&2\nexit 9\n`);
    file("mock-bin/git", `#!/bin/sh\nprintf '123\\n'\n`);
    for (const executable of ["node", "pnpm", "git"]) execFileSync("chmod", ["+x", join(root, "mock-bin", executable)]);
    const env: NodeJS.ProcessEnv = { ...process.env, BUNDLE_TEST_ROOT: root, STILLFAIL_STATION_BUILT: "1", PATH: `${join(root, "mock-bin")}:${process.env.PATH ?? ""}` };
    delete env.STILLFAIL_SIGN_STATION;
    execFileSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), "linux-x64"], { env });
    assert.equal(readFileSync(join(root, "out/stillfail/station/main.js"), "utf8"), "built before");
    assert.equal(readFileSync(join(root, "station/dist/main.js"), "utf8"), "built before", "station/dist left as it was");
    assert.equal(readFileSync(join(root, "out/stillfail/station/pion-rules/rules.wasm"), "utf8"), "fixture");

    rmSync(join(root, "station/dist/pion-rules/rules.wasm"));
    const missing = spawnSync("/bin/sh", [join(root, "scripts/station-bundle.sh"), join(root, "out"), "linux-x64"], { env, encoding: "utf8" });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing station\/dist\/pion-rules\/rules\.wasm/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("files a module finds beside itself are named as they lie beside main.js in a release, where every module is bundled", () => {
  // The release copies them flat beside main.js (package.json build), so a path into another directory of src only
  // works from the source (2026-11-04: the chat's own phone screen looked for ../screens/scrcpy-server and found none).
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const wrong: string[] = [];
  for (const name of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts")) continue;
    readFileSync(join(src, name), "utf8").split("\n").forEach((line, i) => {
      // Built from the source only: mesh's library from a local cargo build, and skills found by where the module runs.
      if (line.includes("native/mesh/target/") || line.includes('import.meta.url.endsWith(".ts")')) return;
      for (const m of line.matchAll(/new URL\("([^"]*)", import\.meta\.url\)/g)) {
        if (!/^\.\/[^/]+\/?$/.test(m[1])) wrong.push(`${name}:${i + 1} ${m[1]}`);
      }
    });
  }
  assert.deepEqual(wrong, []);
});
