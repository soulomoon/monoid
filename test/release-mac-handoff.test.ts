import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// One hosted macos-26 Mac (desktop) signs and notarizes still.fail's and monoid's beta Mac apps at once from
// desktop-build's unsigned bundle, in one keychain opened once; each bucket's token reaches its own put alone, and
// monoid's feed is handed to monoid-desktop-put on Linux for its deltas after release-put.sh --files.
const jobOf = (workflow: string, name: string) =>
  workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, "m"))?.[1];
const stepOf = (job: string, start: RegExp) => {
  const at = job.search(start);
  if (at < 0) return "";
  const rest = job.slice(at);
  const next = rest.slice(1).search(/\n      - /);
  return next < 0 ? rest : rest.slice(0, next + 2);
};

test("desktop signs still.fail's and monoid's beta Mac apps on one macos-26 Mac and hands monoid's off after --files", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktop = jobOf(workflow, "desktop");
  const monoidDesktopPut = jobOf(workflow, "monoid-desktop-put");
  assert.ok(desktop, "desktop job is present");
  assert.ok(monoidDesktopPut, "monoid-desktop-put job is present");
  assert.equal(/^  monoid-desktop:\n/m.test(workflow), false, "no second hosted Mac job queued for monoid's Mac app");
  assert.equal(workflow.match(/^\s+runs-on: macos-26\n[\s\S]*?release-desktop/gm)?.length ?? 0, 1,
    "one macos-26 job signs the beta Mac apps");
  assert.equal(/needs\.monoid-desktop\b(?!-)/.test(workflow), false, "nothing waits on a monoid-desktop job");
  // The run's timing is measured after it ends, of every job it ran, monoid-desktop-put's too (pipeline-after.yml).
  assert.equal(/^  timing:\n/m.test(workflow), false, "timing is not a job of the pipeline");
  assert.equal(/^  monoid-desktop:\n/m.test(workflow), false, "the removed monoid-desktop stays removed");

  // desktop depends on desktop-build alone, on macos-26, and consumes mac-unsigned-<sha>.
  assert.match(desktop, /needs: \[plan, desktop-build\]/);
  assert.match(desktop, /runs-on: macos-26\n/);
  assert.match(desktop, /name: mac-unsigned-\$\{\{ github\.sha \}\}/);
  assert.match(desktop, /\/\.github\/release-desktop-both\.sh\n/, "desktop's sparse checkout has the pair's script");
  assert.match(desktop, /outputs:\n\s+hand: \$\{\{ steps\.hand\.outputs\.key \}\}\n\s+monoid_hand: \$\{\{ steps\.monoid-hand\.outputs\.key \}\}/);
  assert.equal(desktop.includes("name: mac-beta-${{ github.sha }}"), false, "desktop no longer uploads redundant signed mac-beta artifact");

  // One keychain opened once around both, with the signing secrets alone: no Cloudflare token.
  const sign = stepOf(desktop, /- name: Sign and notarize the beta Mac app \(and monoid's beside it\)/);
  assert.ok(sign, "signing step present");
  assert.match(sign, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(sign, /run: python3 \.github\/mac_signing\.py run -- sh \.github\/release-desktop-both\.sh "\$RUNNER_TEMP\/release" "\$RUNNER_TEMP\/monoid"\n/);
  assert.equal(sign.match(/mac_signing\.py run/g)?.length, 1, "the keychain is opened once");
  assert.match(sign, /MONOID_CI: \$\{\{ vars\.MONOID_CI \}\}/);
  for (const secret of ["MACOS_DEVELOPER_ID_KEYCHAIN_B64_1", "MACOS_DEVELOPER_ID_KEYCHAIN_B64_2", "KEYCHAIN_PASSWORD_AFK", "RELEASE_SIGNING_KEY"]) {
    assert.match(sign, new RegExp(`${secret}: \\$\\{\\{ secrets\\.${secret} \\}\\}`), `signing step has ${secret}`);
  }
  assert.equal(/CLOUDFLARE/.test(sign), false, "no Cloudflare token reaches signing");

  // still.fail's put and hand: still.fail's bucket token alone; monoid's: monoid's alone, never failing the job.
  const secretsOf = (step: string) => [...step.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  const put = stepOf(desktop, /- name: Put its files/);
  const hand = stepOf(desktop, /- id: hand\n/);
  const monoidPut = stepOf(desktop, /- name: Put monoid's files/);
  const monoidHand = stepOf(desktop, /- id: monoid-hand\n/);
  assert.ok(put && hand && monoidPut && monoidHand, "still.fail's and monoid's put and hand steps present");
  assert.deepEqual(secretsOf(put), ["CLOUDFLARE_API_TOKEN"]);
  assert.deepEqual(secretsOf(hand), ["CLOUDFLARE_API_TOKEN"]);
  assert.match(put, /STILLFAIL_RELEASE_CACHE_SOURCE="\$GITHUB_WORKSPACE\/pion\/app\/out\/mac\/stillfail-beta-\$build-arm64-mac\.zip"/,
    "still.fail's archive stays at the default out/mac");
  for (const [name, step] of [["monoid's put", monoidPut], ["monoid's hand", monoidHand]] as const) {
    assert.deepEqual(secretsOf(step), ["MONOID_CLOUDFLARE_API_TOKEN"], `${name}: monoid's token alone`);
    assert.match(step, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.MONOID_CLOUDFLARE_API_TOKEN \}\}/);
    assert.match(step, /if: github\.ref == 'refs\/heads\/main' && vars\.MONOID_CI == 'on'\n/, `${name} on main with MONOID_CI`);
    assert.match(step, /continue-on-error: true/, `${name} never fails desktop`);
    assert.match(step, /\[ -f "\$RUNNER_TEMP\/monoid\/mac\/beta\/latest\.json" \] \|\| \{[^}]*exit 0; \}/, `${name} only when monoid's app was made`);
  }
  assert.match(monoidPut, /sh scripts\/release-put\.sh --files "\$RUNNER_TEMP\/monoid" && exit 0\n[\s\S]*::warning::[\s\S]*rm -rf "\$RUNNER_TEMP\/monoid"/);
  assert.match(monoidHand, /if sh scripts\/release-put\.sh --hand "\$RUNNER_TEMP\/monoid"[\s\S]*echo "key=[\s\S]*else[\s\S]*::warning::/);
  const order = [put, hand, monoidPut, monoidHand].map((step) => desktop.indexOf(step));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "still.fail's put and hand first, then monoid's --files before --hand");

  // monoid-desktop-put takes desktop's monoid_hand and runs deltas on ubuntu-24.04.
  assert.match(monoidDesktopPut, /runs-on: ubuntu-24\.04/);
  assert.match(monoidDesktopPut, /needs: \[plan, desktop\]/);
  assert.match(monoidDesktopPut, /needs\.desktop\.result == 'success' && needs\.desktop\.outputs\.monoid_hand != ''/);
  assert.match(monoidDesktopPut, /HANDED: \$\{\{ needs\.desktop\.outputs\.monoid_hand \}\}/);
  assert.deepEqual(secretsOf(monoidDesktopPut), ["MONOID_CLOUDFLARE_API_TOKEN"]);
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

// The pair run for real (.github/release-desktop-both.sh and .github/release-desktop.sh) over a stand-in release.sh:
// both made at once inside one keychain (no nested mac_signing.py), monoid's in its own MBUI_MAC_OUT/MBUI_CACHE,
// monoid's failure never changing still.fail's exit, still.fail's failure still waiting for
// monoid's (the keychain goes as the pair returns). Ordered by a FIFO, not by time.
test("release-desktop-both.sh signs both in one keychain, isolates monoid's files and never lets monoid fail or outlast still.fail", { timeout: 90_000 }, (t) => {
  const source = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "release-desktop-both-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [".github", "scripts", "bin"]) mkdirSync(join(dir, name));
  for (const name of [".github/release-desktop.sh", ".github/release-desktop-both.sh"]) copyFileSync(join(source, name), join(dir, name));
  // (a nested mac_signing.py run would wait on the lock the outer one holds: never called inside it)
  writeFileSync(join(dir, "bin/python3"), "#!/bin/sh\necho \"python3 $*\" >> \"$CALLS\"\nexit 97\n");
  writeFileSync(join(dir, "bin/pnpm"), "#!/bin/sh\nexit 42\n");
  writeFileSync(join(dir, "bin/git"), "#!/bin/sh\nprintf '7232\\n'\n");
  for (const name of ["python3", "pnpm", "git"]) chmodSync(join(dir, "bin", name), 0o755);
  writeFileSync(join(dir, "scripts/release.sh"), `#!/bin/sh
set -eu
[ "$MAC_SIGN_IDENTITY" = 'Developer ID Application: test' ]
[ "$STILLFAIL_SIGNING_KEYCHAIN" = "$FAKE_KEYCHAIN" ]
product=stillfail
if [ "$1" = --product ]; then product=$2; shift 2; fi
[ "$1" = --beta ] && [ "$2" = desktop ]
seen="$SEEN/$product"
mkdir -p "$seen"
printf '%s' "\${MBUI_MAC_OUT:-unset}" > "$seen/mac_out"
printf '%s' "\${MBUI_CACHE:-unset}" > "$seen/cache"
# (the bundle, entitlements and DMG background mac-app.sh writes, where it would write them)
mac=\${MBUI_MAC_OUT:-$FAKE_DEFAULT_MAC}
mkdir -p "$mac"
[ ! -e "$mac/entitlements.plist" ] || { echo "release.sh: $mac/entitlements.plist written by another" >&2; exit 9; }
printf '%s' "$product" > "$mac/entitlements.plist"
if [ "$product" = monoid ]; then
  [ -z "\${ORDER:-}" ] || cat "$ORDER" > /dev/null
  [ "\${FAIL_MONOID:-}" != 1 ] || { echo "monoid: notarytool said Invalid" >&2; exit 4; }
  # (Apple's notary never answering monoid's: a child of its own, as notarytool is, waited on)
  if [ "\${HANG_MONOID:-}" = 1 ]; then echo "monoid: waiting on notarytool"; sleep 600 & echo $! > "$SEEN/hung.pid"; wait; fi
else
  [ -z "\${ORDER:-}" ] || printf go > "$ORDER"
  [ "\${FAIL_STILLFAIL:-}" != 1 ] || { echo "still.fail: notarytool said Invalid" >&2; exit 5; }
fi
mkdir -p "$RELEASE_DIR/desktop" "$RELEASE_DIR/mac/beta"
printf "$product-signed" > "$RELEASE_DIR/desktop/$product-beta-0.1.7232-arm64-mac.zip"
printf "$product-dmg" > "$RELEASE_DIR/desktop/$product-beta-0.1.7232-arm64-mac.dmg"
printf "$product-feed" > "$RELEASE_DIR/mac/beta/latest.json"
[ "$product" != stillfail ] || printf legacy > "$RELEASE_DIR/desktop/stillfail-beta-mac.yml"
`);
  let n = 0;
  const run = (extra: Record<string, string>, monoidCi = "on") => {
    const at = join(dir, `run-${++n}`);
    const temp = join(at, "temp");
    mkdirSync(temp, { recursive: true });
    const env: Record<string, string> = {
      ...process.env as Record<string, string>, PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: temp,
      MAC_SIGN_IDENTITY: "Developer ID Application: test", STILLFAIL_SIGNING_KEYCHAIN: join(at, "signing.keychain-db"),
      FAKE_KEYCHAIN: join(at, "signing.keychain-db"), STILLFAIL_NOTARY_PROFILE: "notary",
      MBUI_CACHE: join(at, "ci-release"), MBUI_MAC_CACHE: join(at, "ci-mac-cache"),
      FAKE_DEFAULT_MAC: join(at, "pion-app-out-mac"), SEEN: join(at, "seen"), CALLS: join(at, "calls"),
      MONOID_CI: monoidCi, CLOUDFLARE_API_TOKEN: "", ...extra,
    };
    for (const name of ["MBUI_MAC_OUT", "UNSIGNED"]) delete env[name];
    const result = spawnSync("sh", [".github/release-desktop-both.sh", join(temp, "release"), join(temp, "monoid")],
      { cwd: dir, encoding: "utf8", env, timeout: 30_000 });
    const seen = (product: string, what: string) => readFileSync(join(at, "seen", product, what), "utf8");
    return { at, temp, result, seen, out: (path: string) => join(temp, path) };
  };

  // Both made, each its own files.
  const both = run({});
  assert.equal(both.result.status, 0, both.result.stdout + both.result.stderr);
  assert.equal(existsSync(join(both.at, "calls")), false, "mac_signing.py is not run again inside the open keychain");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-0.1.7232-arm64-mac.zip"), "utf8"), "stillfail-signed");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-0.1.7232-arm64-mac.dmg"), "utf8"), "stillfail-dmg");
  assert.equal(readFileSync(both.out("release/desktop/stillfail-beta-mac.yml"), "utf8"), "legacy");
  assert.equal(readFileSync(both.out("monoid/desktop/monoid-beta-0.1.7232-arm64-mac.zip"), "utf8"), "monoid-signed");
  assert.equal(readFileSync(both.out("monoid/mac/beta/latest.json"), "utf8"), "monoid-feed");
  assert.equal(existsSync(both.out("monoid/desktop/stillfail-beta-mac.yml")), false);
  assert.equal(both.seen("stillfail", "mac_out"), "unset", "still.fail's app at the default out/mac");
  assert.equal(both.seen("stillfail", "cache"), join(both.at, "ci-release"));
  assert.equal(both.seen("monoid", "mac_out"), both.out("mac-monoid"));
  assert.equal(both.seen("monoid", "cache"), both.out("mbui-cache-monoid"));
  assert.equal(readFileSync(join(both.at, "pion-app-out-mac/entitlements.plist"), "utf8"), "stillfail");
  assert.equal(readFileSync(both.out("mac-monoid/entitlements.plist"), "utf8"), "monoid");
  assert.match(both.result.stdout, /::group::monoid's beta Mac app/);
  assert.deepEqual(readdirSync(both.temp).filter((f) => f.startsWith("stillfail-release.")), [], "each release-desktop.sh cleans its own");

  // monoid's failure: still.fail's made and exits 0, monoid's out removed, its log printed, a warning.
  const monoidFailed = run({ FAIL_MONOID: "1" });
  assert.equal(monoidFailed.result.status, 0, monoidFailed.result.stdout + monoidFailed.result.stderr);
  assert.equal(readFileSync(monoidFailed.out("release/mac/beta/latest.json"), "utf8"), "stillfail-feed");
  assert.equal(existsSync(monoidFailed.out("monoid")), false, "a failed monoid hands nothing on");
  assert.match(monoidFailed.result.stdout, /monoid: notarytool said Invalid/);
  assert.match(monoidFailed.result.stdout, /::warning::monoid's beta Mac app was not signed and notarized/);
  assert.equal(readFileSync(monoidFailed.out("monoid-desktop.log"), "utf8").includes("notarytool said Invalid"), true);

  // still.fail's failure fails the pair, after monoid's (which waits on still.fail's start through the FIFO) is done.
  const fifo = join(dir, "order");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const stillfailFailed = run({ FAIL_STILLFAIL: "1", ORDER: fifo });
  assert.notEqual(stillfailFailed.result.status, 0, "still.fail's failure fails the job");
  assert.match(stillfailFailed.result.stdout, /::error::still\.fail's beta Mac app was not signed and notarized/);
  assert.equal(existsSync(stillfailFailed.out("release")), false, "a failed still.fail hands nothing on");
  assert.equal(readFileSync(stillfailFailed.out("monoid/mac/beta/latest.json"), "utf8"), "monoid-feed",
    "monoid's run finished inside the keychain before the pair returned");

  // monoid's never ending: stopped within its budget, every process of it gone, still.fail's exit 0 and files whole.
  const t0 = Date.now();
  const hung = run({ HANG_MONOID: "1", MONOID_BUDGET_S: "1", MONOID_GRACE_S: "1" });
  assert.equal(hung.result.status, 0, hung.result.stdout + hung.result.stderr);
  assert.ok(Date.now() - t0 < 20_000, `stopped within its budget, not waited for (${Date.now() - t0} ms)`);
  assert.equal(readFileSync(hung.out("release/mac/beta/latest.json"), "utf8"), "stillfail-feed");
  assert.equal(existsSync(hung.out("monoid")), false, "a stopped monoid hands nothing on");
  assert.match(hung.result.stdout, /monoid: waiting on notarytool/);
  assert.match(hung.result.stdout, /::warning::monoid's beta Mac app was stopped after \d+ s, not done/);
  const hungPid = Number(readFileSync(join(hung.at, "seen", "hung.pid"), "utf8"));
  assert.throws(() => process.kill(hungPid, 0), "monoid's own child (notarytool's place) is gone before the pair returns");
  assert.equal(existsSync(hung.out("monoid-desktop.status")), false);

  // MONOID_CI off: still.fail's alone, nothing of monoid's.
  const alone = run({}, "off");
  assert.equal(alone.result.status, 0, alone.result.stderr);
  assert.equal(existsSync(join(alone.at, "seen", "monoid")), false);
  assert.equal(existsSync(alone.out("monoid")), false);
  assert.equal(existsSync(alone.out("monoid-desktop.log")), false);
});

// mac-app.sh, beta.sh and release.sh keep out/mac unless MBUI_MAC_OUT says another directory; mac-dmg.sh verifies with
// retries and writes its background under a name of its own until whole.
test("MBUI_MAC_OUT moves the Mac app's directory and nothing else, and mac-dmg.sh shares no temporary file", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const macApp = readFileSync(join(root, "pion/app/scripts/mac-app.sh"), "utf8");
  const beta = readFileSync(join(root, "pion/app/scripts/beta.sh"), "utf8");
  const release = readFileSync(join(root, "scripts/release.sh"), "utf8");
  const dmg = readFileSync(join(root, "pion/app/scripts/mac-dmg.sh"), "utf8");
  const outLines = macApp.match(/^OUT=\$\{MBUI_MAC_OUT:-\$A\/out\/mac\}\nOUT=\$\{OUT%\/\}\n/m)?.[0];
  const betaLines = beta.match(/^  local macout=\$\{MBUI_MAC_OUT:-\$WORK\/out\/mac\}\n.*\n/m)?.[0];
  assert.ok(outLines && betaLines, "mac-app.sh's OUT and beta.sh's macout read MBUI_MAC_OUT");
  const said = (script: string, env: Record<string, string>) => {
    const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  // (one core, the Pion one's: its app in out/mac, no directory of its own beside it)
  for (const [core, suffix] of [["pion", ""]] as const) {
    assert.equal(said(`${outLines}echo "$OUT"`, { A: "/a", STILLFAIL_CORE: core }), `/a/out/mac${suffix}`);
    assert.equal(said(`${outLines}echo "$OUT"`, { A: "/a", STILLFAIL_CORE: core, MBUI_MAC_OUT: "/t/mac-monoid/" }), `/t/mac-monoid${suffix}`);
    const shell: string = `f() {\n${betaLines}echo "$macout"\n}\nf`;
    assert.equal(said(shell, { WORK: "/a", CORE: core }), `/a/out/mac${suffix}`);
    assert.equal(said(shell, { WORK: "/a", CORE: core, MBUI_MAC_OUT: "/t/mac-monoid" }), `/t/mac-monoid${suffix}`);
  }
  assert.match(release, /macout=\$\{MBUI_MAC_OUT:-\$root\/pion\/app\/out\/mac\}/);
  assert.match(release, /for attempt in 1 2 3; do\n\s+if hdiutil verify "\$app_dmg" >\/dev\/null; then verified=1; break; fi\n\s+\[ "\$attempt" = 3 \] \|\| \{[^}]*sleep 2; \}/,
    "release.sh verifies the DMG with mac-dmg.sh's three tries");
  assert.equal(/^\s*hdiutil verify "\$app_dmg" >\/dev\/null \|\|/m.test(release), false, "no bare one-try hdiutil verify");
  // (out/.macos-min, shared by every variant, written only by a build of the app, never by `sign` or MBUI_MAC_FROM's renaming)
  assert.match(macApp, /^if \[ "\$\{1:-build\}" != sign \] && \[ -z "\$\{MBUI_MAC_FROM:-\}" \] && \[ "\$\(cat out\/\.macos-min/m);
  assert.equal(macApp.match(/out\/\.macos-min/g)?.length, 2, "out/.macos-min read and written in that one place");
  assert.match(dmg, /retry_hdiutil verify "\$DMG_OUT"/);
  assert.equal(/^\s*hdiutil verify/m.test(dmg), false, "no bare hdiutil verify");
  assert.match(dmg, /-out "\$BG_CACHE\.tmp\.\$\$"/);
  assert.match(dmg, /mv -f "\$BG_CACHE\.tmp\.\$\$" "\$BG_CACHE"/);
  assert.match(dmg, /WORK="\$\(mktemp -d /);
});

test("desktop-build routes main to Mini1 with R2 --hand and desktop supports --unhand or artifact fallback", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const workflow = readFileSync(join(root, ".github/workflows/pipeline.yml"), "utf8");
  const desktopBuild = workflow.match(/^  desktop-build:\n([\s\S]*?)(?=^  desktop:\n)/m)?.[1];
  const desktop = workflow.match(/^  desktop:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const put = workflow.match(/^  put-mac:\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  const putSteps = workflow.match(/^    steps: &put-steps\n([\s\S]*?)(?=^  [\w-]+:\n)/m)?.[1];
  assert.ok(desktopBuild && desktop && put && putSteps, "desktop-build, desktop, put-mac jobs and put-steps present");

  assert.match(desktopBuild, /runs-on: \$\{\{ github\.ref == 'refs\/heads\/main' && vars\.MINI1 != 'off' && fromJSON\('\["self-hosted","macos-ci"\]'\) \|\| 'macos-26' \}\}/);
  assert.match(desktopBuild, /outputs:\n\s+hand: \$\{\{ steps\.hand\.outputs\.key \}\}\n\s+hand_sha256: \$\{\{ steps\.hand\.outputs\.sha256 \}\}/);
  assert.match(desktopBuild, /fetch-depth: \$\{\{ runner\.environment == 'self-hosted' && '0' \|\| '1' \}\}/);
  assert.match(desktopBuild, /uses: \.\/\.github\/actions\/setup-mac/);
  assert.match(desktopBuild, /STILLFAIL_HAND_SHA256_OUT="\$RUNNER_TEMP\/hand\.sha256" sh scripts\/release-put\.sh --hand "\$RUNNER_TEMP\/mac-unsigned"/);

  for (const [name, body] of [["desktop", desktop]] as const) {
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

  const putUnhand = putSteps.match(/name: What macos-ci's job handed over[\s\S]*?(?=\n      - )/)?.[0] ?? "";
  assert.ok(putUnhand, "put-steps' unhand step present");
  assert.match(putUnhand, /--unhand "\$RUNNER_TEMP\/release" \$HANDED/);
  // put-mac unhands desktop's feed alone: desktop-build's bundle.zip never goes into the releases
  assert.match(put, /^      HANDED: \$\{\{ needs\.desktop\.outputs\.hand \}\}$/m, "put-mac unhands desktop's handover");
  assert.equal(put.includes("desktop-build.outputs.hand"), false, "put-mac must never unhand desktop-build bundle.zip into releases");
  // nothing drops it: a `--failed` rerun of desktop reads it again; scripts/release-prune.ts deletes it after two days
  assert.equal(/release-put\.sh --drop/.test(putSteps), false, "no put drops a handover");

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
