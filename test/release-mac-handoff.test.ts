import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// Both still.fail (desktop) and monoid (monoid-desktop) sign in parallel directly from desktop-build's
// unsigned bundle (mac-unsigned-<sha>), and monoid-desktop hands its feed to monoid-desktop-put on Linux
// for delta generation after release-put.sh --files uploads and removes the staging archive.
test("desktop and monoid-desktop both consume mac-unsigned in parallel and monoid-desktop hands off after --files", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktop = workflow.match(/^  desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const monoidDesktop = workflow.match(/^  monoid-desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const monoidDesktopPut = workflow.match(/^  monoid-desktop-put:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  assert.ok(desktop, "desktop job is present");
  assert.ok(monoidDesktop, "monoid-desktop job is present");
  assert.ok(monoidDesktopPut, "monoid-desktop-put job is present");

  // Both signing jobs depend on desktop-build and consume mac-unsigned-<sha> directly in parallel.
  assert.match(desktop, /needs: \[plan, desktop-build\]/);
  assert.match(monoidDesktop, /needs: \[plan, desktop-build\]/);
  assert.match(desktop, /name: mac-unsigned-\$\{\{ github\.sha \}\}/);
  assert.match(monoidDesktop, /name: mac-unsigned-\$\{\{ github\.sha \}\}/);
  assert.equal(desktop.includes("name: mac-beta-${{ github.sha }}"), false, "desktop no longer uploads redundant signed mac-beta artifact");

  // monoid-desktop puts --files before --hand, and monoid-desktop-put runs deltas on ubuntu-24.04.
  const putFiles = monoidDesktop.indexOf('sh scripts/release-put.sh --files "$RUNNER_TEMP/release"');
  const hand = monoidDesktop.indexOf('sh scripts/release-put.sh --hand "$RUNNER_TEMP/release"');
  assert.ok(putFiles >= 0 && hand > putFiles, "monoid-desktop puts --files before --hand");
  assert.match(monoidDesktopPut, /runs-on: ubuntu-24\.04/);
  assert.match(monoidDesktopPut, /needs: \[plan, monoid-desktop\]/);
  assert.match(monoidDesktopPut, /release-deltas\.ts/);

  // release-put.sh --files uploads the signed archive and removes the local staging copy while leaving feeds for --hand.
  const tmp = mkdtempSync(join(tmpdir(), "release-mac-handoff-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), release = join(tmp, "release"), bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(join(release, "desktop"), { recursive: true });
  mkdirSync(join(release, "mac", "beta"), { recursive: true });
  writeFileSync(join(bin, "curl"), `#!/bin/sh
upload=
while [ "$#" -gt 0 ]; do
  case "$1" in -T) shift; upload=$1 ;; esac
  shift
done
[ -n "$upload" ] && cp "$upload" "$FAKE_OBJECT"
`);
  chmodSync(join(bin, "curl"), 0o755);
  const archive = join(release, "desktop", "monoid-beta-0.1.123-arm64-mac.zip");
  const feed = join(release, "mac", "beta", "latest.json");
  writeFileSync(archive, "signed archive");
  writeFileSync(feed, '{"versionCode":123}\n');
  const result = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", release], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake", STILLFAIL_DIRECT_DNS: "", FAKE_OBJECT: bucket },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(bucket, "utf8"), "signed archive");
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(feed), true, "feed stays for --hand");
});
