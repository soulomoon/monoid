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

test("desktop-build routes main to Mini1 with R2 --hand and both signing jobs support --unhand or artifact fallback", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktopBuild = workflow.match(/^  desktop-build:\n([\s\S]*?)(?=^  desktop:\n)/m)?.[1];
  const desktop = workflow.match(/^  desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const monoidDesktop = workflow.match(/^  monoid-desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const put = workflow.match(/^  put:\n([\s\S]*?)(?=^  release-prune:\n)/m)?.[1];
  assert.ok(desktopBuild && desktop && monoidDesktop && put, "desktop-build, desktop, monoid-desktop, put jobs present");

  assert.match(desktopBuild, /runs-on: \$\{\{ github\.ref == 'refs\/heads\/main' && vars\.MINI1 != 'off' && fromJSON\('\["self-hosted","macos-ci"\]'\) \|\| 'macos-26' \}\}/);
  assert.match(desktopBuild, /outputs:\n\s+hand: \$\{\{ steps\.hand\.outputs\.key \}\}\n\s+hand_sha256: \$\{\{ steps\.hand\.outputs\.sha256 \}\}/);
  assert.match(desktopBuild, /fetch-depth: \$\{\{ runner\.environment == 'self-hosted' && '0' \|\| '1' \}\}/);
  assert.match(desktopBuild, /uses: \.\/\.github\/actions\/setup-mac/);
  assert.match(desktopBuild, /STILLFAIL_HAND_SHA256_OUT="\$RUNNER_TEMP\/hand\.sha256" sh scripts\/release-put\.sh --hand "\$RUNNER_TEMP\/mac-unsigned"/);

  for (const [name, body] of [["desktop", desktop], ["monoid-desktop", monoidDesktop]] as const) {
    assert.match(body, /if: needs\.desktop-build\.outputs\.hand != ''/, `${name} checks R2 handoff output`);
    assert.match(body, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_API_TOKEN \}\}/, `${name} unhands from still.fail R2 bucket`);
    assert.match(body, /STILLFAIL_HAND_EXPECT_SHA256: \$\{\{ needs\.desktop-build\.outputs\.hand_sha256 \}\}/, `${name} verifies handoff tar SHA-256 before extraction`);
    assert.match(body, /\[ -n "\$STILLFAIL_HAND_EXPECT_SHA256" \]/, `${name} fails closed when hand_sha256 is empty`);
    assert.match(body, /sh scripts\/release-put\.sh --unhand \.ci\/mac-unsigned \$HANDED/, `${name} extracts bundle.zip into .ci/mac-unsigned`);
    assert.match(body, /if: needs\.desktop-build\.outputs\.hand == ''/, `${name} keeps actions/download-artifact fallback`);
  }

  // Hosted branch release_smoke stays warm after main updates updater/toolchain: pion-updater.yml macos publishes the
  // exact same mbui-mac-updater-v2-* key (minos=12.0) on refs/heads/main when pipeline.yml skips desktop-updater-mac.
  const pionUpdater = readFileSync(join(root, ".github/workflows/pion-updater.yml"), "utf8");
  const updaterKeyInPipeline = desktopBuild.match(/key: (mbui-mac-updater-v2-\$\{\{ hashFiles\([^)]+\) \}\})/)?.[1];
  const updaterKeyInPionUpdater = pionUpdater.match(/key: (mbui-mac-updater-v2-\$\{\{ hashFiles\([^)]+\) \}\})/)?.[1];
  assert.ok(updaterKeyInPipeline && updaterKeyInPionUpdater, "mbui-mac-updater-v2 cache key present in both workflows");
  assert.equal(updaterKeyInPionUpdater, updaterKeyInPipeline, "pion-updater.yml saves the exact mbui-mac-updater-v2 key restored by hosted desktop-build");
  assert.match(pionUpdater, /MACOSX_DEPLOYMENT_TARGET=12\.0 bash pion\/updater\/scripts\/build\.sh darwin-arm64/);
  assert.match(pionUpdater, /\[ "\$minos" = "12\.0" \]/);
  assert.match(pionUpdater, /pion\/app\/out\/mac\/stillfail-updater-darwin-arm64/);

  const putUnhand = put.match(/name: What macos-ci's jobs handed over[\s\S]*?(?=\n      - )/)?.[0] ?? "";
  const putDrop = put.match(/name: Drop staged handovers[\s\S]*$/)?.[0] ?? "";
  assert.ok(putUnhand && putDrop, "put unhand and drop steps present");
  assert.equal(putUnhand.includes("desktop-build.outputs.hand"), false, "put must never unhand desktop-build bundle.zip into releases");
  assert.match(putDrop, /vars\.MONOID_CI != 'on' && needs\.desktop-build\.outputs\.hand \|\| ''/, "put only drops desktop-build handoff when monoid-desktop is disabled");

  // Round-trip bundle.zip via release-put.sh --hand -> --unhand with SHA-256 verification and tamper refusal.
  const tmp = mkdtempSync(join(tmpdir(), "release-mac-hand-roundtrip-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), src = join(tmp, "mac-unsigned"), dst = join(tmp, "unhanded"), bucket = join(tmp, "bucket");
  const shaFile = join(tmp, "hand.sha256");
  mkdirSync(bin);
  mkdirSync(src);
  mkdirSync(bucket);
  writeFileSync(join(src, "bundle.zip"), "PK\x03\x04unsigned-beta-mac-bundle");
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; https://*) url=$1 ;; esac
  shift
done
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  chmodSync(join(bin, "curl"), 0o755);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`,
    CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake", STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket,
  };
  const handed = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--hand", src], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_SHA256_OUT: shaFile },
  });
  assert.equal(handed.status, 0, handed.stderr);
  const key = handed.stdout.trim().split("\n").at(-1)!;
  const sha = readFileSync(shaFile, "utf8").trim();
  assert.match(key, /^staged\/\d+-[0-9a-f]+\/hand-[0-9a-f]+\.tar$/);
  assert.match(sha, /^[0-9a-f]{64}$/);
  const unhanded = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dst, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: sha },
  });
  assert.equal(unhanded.status, 0, unhanded.stderr);
  assert.equal(readFileSync(join(dst, "bundle.zip"), "utf8"), "PK\x03\x04unsigned-beta-mac-bundle");

  // Tampered R2 object must fail closed BEFORE tar extracts anything.
  const dstTampered = join(tmp, "unhanded-tampered");
  const objPath = join(bucket, key.replace(/\//g, "_"));
  writeFileSync(objPath, Buffer.concat([readFileSync(objPath), Buffer.from("tampered")]));
  const tampered = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dstTampered, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: sha },
  });
  assert.notEqual(tampered.status, 0, "tampered handoff must fail");
  assert.match(tampered.stderr, /handoff digest mismatch/);
  assert.equal(existsSync(join(dstTampered, "bundle.zip")), false, "tampered tar must not be extracted");

  // Malformed expected digest must also fail closed before extracting.
  const dstBadSha = join(tmp, "unhanded-bad-sha");
  const badSha = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--unhand", dstBadSha, key], {
    cwd: root, encoding: "utf8", env: { ...env, STILLFAIL_HAND_EXPECT_SHA256: "not-a-sha" },
  });
  assert.notEqual(badSha.status, 0, "malformed expected digest must fail");
  assert.equal(existsSync(join(dstBadSha, "bundle.zip")), false, "malformed digest must not extract");
});
