#!/usr/bin/env bash
# Which parts a change deploys and which checks it runs (pipeline.yml's plan): the paths it changed on stdin, one a
# line; `range` (all: every file, as when there is no deployed/beta) and GITHUB_REF, GITHUB_EVENT_NAME from the
# environment. Prints key=value lines (GITHUB_OUTPUT's). scripts/plan-covers.ts checks, path by path, that every file a
# deployed part is built from deploys it (sourced with PLAN_SOURCE=1: `decide` for `changed`, one path).
set -eu

# Whether a changed path matches $1 (and, has_but, not $2). One path (plan-covers.ts asks of thousands one at a time)
# is matched in the shell, many with grep.
has() {
  if [[ $changed != *$'\n'* ]]; then [[ $changed =~ $1 ]]; else printf '%s\n' "$changed" | grep -qE "$1"; fi
}
has_but() {
  if [[ $changed != *$'\n'* ]]; then [[ $changed =~ $1 ]] && ! [[ $changed =~ $2 ]]; else printf '%s\n' "$changed" | grep -E "$1" | grep -qvE "$2"; fi
}

# Static path patterns read once from scripts/check.sh (plan-covers.ts calls decide() for ~1,000 paths in a loop).
_plan_check_sh="$(dirname "${BASH_SOURCE[0]}")/check.sh"
_plan_station_paths=$(sed -n "s/^ *station_paths='\(.*\)'\$/\1/p" "$_plan_check_sh")
[ -n "$_plan_station_paths" ] || { echo "scripts/plan.sh: no station_paths in scripts/check.sh" >&2; exit 1; }
_plan_station_paths_but=$(sed -n "s/^ *station_paths_but='\(.*\)'\$/\1/p" "$_plan_check_sh")
[ -n "$_plan_station_paths_but" ] || { echo "scripts/plan.sh: no station_paths_but in scripts/check.sh" >&2; exit 1; }
_plan_core_test_paths=$(sed -n "s/^ *core_test_paths='\(.*\)'\$/\1/p" "$_plan_check_sh")
[ -n "$_plan_core_test_paths" ] || { echo "scripts/plan.sh: no core_test_paths in scripts/check.sh" >&2; exit 1; }

decide() {
  # The agents' rules (AGENTS.md, CLAUDE.md) are built into nothing, and kept true by small changes of their own: one
  # deploys and releases nothing (client/core-ts/AGENTS.md alone put out the web, the admin and three apps' betas, by
  # its directory). scripts/plan-covers.ts holds it.
  # (the right side reads the caller's `changed`: it is expanded before the local one is made)
  local changed="$changed"
  if [[ $changed != *$'\n'* ]]; then
    if [[ $changed =~ (^|/)(AGENTS|CLAUDE)\.md$ ]]; then changed=""; fi
  else
    changed="$(printf '%s\n' "$changed" | grep -vE '(^|/)(AGENTS|CLAUDE)\.md$' || true)"
  fi
  # Part by part.
  static=()
  # A reviewed stable release gets a fresh, pinned web artifact even when only its notes changed.
  if has '^docs/releases/'; then static+=(web-beta); fi
  # (the app's page, each of the web app's pages: the pure-Pion app built into it, pion/app/scripts/web-app.sh; the
  # Worker that serves them, cloud/src/web.ts: pion/app and pion/ui (their packages, their invar pin, the bundle's own
  # JS in pion/app/web, the files it carries) and the pionc it is built with (pion/app/TOOLCHAIN) are what it is made of)
  if has '^(web/|client/|libs/mesh-transport/|rules/js/|shared/(release-keys|moved-from|station-busy|tofu-form|bitwarden-match|hub-stream-(frame|routes|zstd))\.ts$|package\.json$|pnpm-lock\.yaml$|cloud/(deploy\.py|build-static\.ts|wrangler\.web-beta\.jsonc|src/(web|compat)\.ts)$|pion/(app|ui)/(packages/|scripts/|web/|pion\.(toml|lock)$)|pion/app/TOOLCHAIN(_SEED)?$)' && [ ${#static[@]} = 0 ]; then static+=(web-beta); fi
  if has '^(web/|client/|rules/js/|shared/(release-keys|moved-from|station-busy|tofu-form|bitwarden-match|hub-stream-(frame|routes|zstd))\.ts$|package\.json$|pnpm-lock\.yaml$|cloud/(deploy\.py|build-static\.ts|wrangler\.admin\.jsonc)$)'; then static+=(admin); fi
  if has '^cloud/(src/preview\.ts|build-static\.ts|wrangler\.preview\.jsonc)$'; then static+=(preview); fi
  # (the official site, website/, with the legal pages it serves from web/public)
  if has '^website/' || has '^(web/public/((en/)?(terms|privacy|trademark|support)\.html|legal\.css|favicon-beta\.svg|favicon-beta-32\.png|apple-touch-icon-beta\.png)$|cloud/wrangler\.site-beta\.jsonc$)'; then static+=(site-beta); fi
  if has '^cloud/(status/|wrangler\.status\.jsonc$)'; then static+=(status); fi
  api=false
  if has_but '^cloud/(src/|wrangler\.jsonc$|package\.json$|deploy\.py$)' '^cloud/src/(relay|relay-worker|preview)\.ts$'; then api=true; fi
  # (and what cloud/src takes from outside cloud/: the lock's rules through shared/lock.ts, how the station keeps
  # a lock's forks, the client's words and limits; none of them deployed it, so a change to the rules alone reached no
  # cloud, 2026-11-05)
  if has '^(rules/js/|shared/(lock|log-keep|rules-runtime)\.ts$|client/(i18n/|limits\.ts$|core-ts/src/(picture-relay|lock-form|plain)\.ts$))'; then api=true; fi
  relay=false
  if has '^cloud/(src/(relay|relay-worker|limits|auth)\.ts|Dockerfile|relay-entrypoint\.sh|wrangler\.relay\.jsonc)$'; then relay=true; fi
  station=false
  # The station in TypeScript, its native parts (vendor/: the mesh addon's iroh; the shell its Pion programs link, client/shell
  # and the Cargo files of its workspace), its Pion reader/builder
  # (pion/station and pion/base/packages/base_codec), its opt-in Pion station (pion/station-host, the pion/station-main packages it links, and pion/rules/packages), the rules it checks the lock and
  # vaults by (rules/js, pion/rules/js: the default engine it bundles as pion-rules/), what it shares with the core (shared/, client/core-ts/src: scripts/plan-covers.ts finds which), the words it says, the installer it carries (cloud/src/install*.ts: scripts/installers.ts), its deltas (scripts/delta.ts, delta-fast.c, release-deltas.ts).
  if has '^(station/(src|native|assets)/|shared/|client/shell/|libs/mesh-transport/|rules/js/|pion/rules/js/|client/core-ts/src/(shapes/[^/]+|lock-form|rig-form|whitespace|titles|chat-row|cache-policy|codex-quota|mediaFacts|digest|redact|preset-records|features|model-speed)\.ts$|station/(package\.json|pnpm-lock\.yaml)$|vendor/|client/i18n/|bin/|client/Cargo\.(toml|lock)$|scripts/(release|station-bundle)\.sh$|scripts/(posthog-key|native|installers|release-sign|delta|release-deltas)\.ts$|scripts/delta-fast\.c$|cloud/src/(install|install-windows|i18n)\.ts$)'; then station=true; fi
  if has_but '^(pion/station/(TOOLCHAIN$|pion\.(toml|lock)$|scripts/(build|ensure-pionc)\.sh$|packages/)|pion/station-main/|pion/station-host/|pion/rules/packages/|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|-interop\.mjs$|/README\.md$|^pion/station-host/(.*/)?(tests|integration)/)'; then station=true; fi
  # The beta Android app: pion/app's in the Kotlin one's place (scripts/release.sh --beta android), released for a
  # change to what its beta is made of (pion/app/scripts/beta.sh APP_SRC: its code, its Android host's Java, JZlib
  # among it, the client's, media's, vendor's), to the tool that packs and repacks its APK (pion/app/tools/apk: the
  # repacked APK is what the app's delta applier makes byte for byte), or to how it is released (its deltas too). Not
  # for the four config files the core's key ends with (pion/app/scripts/core.sh HBC_TREES: the
  # root's and station/'s package.json and tsconfig.json), on purpose, here and for the Mac's and Windows' below: the
  # key keeps a wrong core.hbc from being taken, this says which pushes release the apps, and those four change about
  # twice a day (station/package.json's packages) without changing the core. One that does change it ships with the
  # next release, its core made anew because the key changed. pion/app and pion/ui (their packages, their invar pin)
  # and how its APK is made (android-pion.sh, pion/app/scripts, and the pionc it is built with: pion/app/TOOLCHAIN,
  # bootstrapped by pion/station/scripts/ensure-pionc.sh) are what it is made of too.
  android_beta=false
  if has '^(pion/app/(android|ios|native|assets|tools)/|pion/app/mbui\.json$|client/|libs/mesh-transport/|rules/js/|shared/(release-keys|moved-from|station-busy|tofu-form|bitwarden-match|hub-stream-(frame|routes|zstd))\.ts$|web/public/avatars/index\.json$|media/|vendor/|scripts/(release\.sh|native\.ts|delta\.ts|delta-fast\.c|release-deltas\.ts)$|\.github/release\.sh$|pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/app/TOOLCHAIN(_SEED)?$|pion/station/scripts/ensure-pionc\.sh$)'; then android_beta=true; fi
  # The beta Mac app: pion/app's in the Electron one's place (scripts/release.sh --beta desktop), released, as the
  # Android one, for a change to what its Mac app is made of (its code, its Mac host, the client's, media's, vendor's)
  # or to how it is built and released, as Windows' below: pion/app and pion/ui, their invar pin and the pionc they are
  # built with (pion/app/TOOLCHAIN, .github/actions/pion-ui) are what both are made of too.
  mac_beta=false
  if has '^(pion/app/(macos|native|assets)/|pion/app/mbui\.json$|client/|libs/mesh-transport/|rules/js/|shared/(release-keys|moved-from|station-busy|tofu-form|bitwarden-match|hub-stream-(frame|routes|zstd))\.ts$|web/public/avatars/index\.json$|media/|vendor/|scripts/(release|mac-feeds)\.sh$|scripts/(native|delta|release-deltas|release-sign)\.ts$|scripts/delta-fast\.c$|\.github/(release-desktop\.sh|mac_signing\.py)$|pion/station/TOOLCHAIN$|pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/app/TOOLCHAIN(_SEED)?$|\.github/actions/pion-ui/)' || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then mac_beta=true; fi
  # Prebuild the macOS Pion updater in its own job only when its inputs or station toolchain changed (<1% of commits);
  # otherwise desktop-build restores mbui-mac-updater-v2-* inline from cache without spending a hosted macos-26 slot.
  mac_updater=false
  if has '^pion/station/TOOLCHAIN$' || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then mac_updater=true; fi
  # The beta Windows app: pion/app's in the Electron one's place (scripts/release.sh --beta desktop-win), released, as
  # the Mac one, for a change to what its Windows app is made of (its code, its Windows host, its installer, the
  # client's, media's, vendor's) or to how it is built and released.
  win_beta=false
  if has '^(pion/app/(windows|native|assets)/|pion/app/mbui\.json$|client/|libs/mesh-transport/|rules/js/|shared/(release-keys|moved-from|station-busy|tofu-form|bitwarden-match|hub-stream-(frame|routes|zstd))\.ts$|web/public/avatars/index\.json$|media/|vendor/|scripts/(release|win-feeds)\.sh$|scripts/(native|delta|release-deltas|release-sign)\.ts$|scripts/delta-fast\.c$|pion/station/TOOLCHAIN$|pion/(app|ui)/(packages/|scripts/|pion\.(toml|lock)$)|pion/app/TOOLCHAIN(_SEED)?$|\.github/actions/pion-ui/)' || has_but '^(pion/updater/(packages/|scripts/build\.sh$|pion\.(toml|lock)$)|pion/base/packages/base_codec/)' '(_test\.(pion|c)$|/README\.md$)'; then win_beta=true; fi
  # The app's Windows shell and engine, prebuilt: fetched and the shell's tests run (windows-natives), for a
  # change to what they are made of.
  windows_natives=false
  if has '^(client/shell/|libs/mesh-transport/|client/Cargo\.(toml|lock)$|vendor/|client/hermes-host/engine/|scripts/native\.ts$)'; then windows_natives=true; fi
  # The launcher's and the screen's tests on Windows (launcher-windows: the launcher's own code there, a renew under
  # stillfail-station-w; the screen's service pipe and view), for a change to either, to the Windows installer that
  # hands over through the launcher, or to CI's own files.
  launcher_windows=false
  if has '^(station/native/(launcher|screen)/|cloud/src/install-windows\.ts$)' || has_but '^\.github/' '^\.github/workflows/(mbui-|preview\.yml$|cache-prune\.yml$|side\.yml$|main-natives-linux\.yml$|pion-(ui|station|station-main|updater)\.yml$)'; then launcher_windows=true; fi
  # The station's tests (check-station: scripts/check.sh's station-tests, in slices on Linux runners): for a change to
  # what they read, as check.sh says it (its station_paths, read from there: said once), to the check itself, or to
  # CI's own files (which make every check run whole: pipeline.yml).
  station_tests=false
  station_paths=$_plan_station_paths
  station_paths_but=$_plan_station_paths_but
  if has_but "$station_paths" "$station_paths_but" || has '^scripts/check\.sh$' || has_but '^\.github/' '^\.github/workflows/(mbui-|preview\.yml$|cache-prune\.yml$|side\.yml$|main-natives-linux\.yml$|pion-(ui|station|station-main|updater)\.yml$)'; then station_tests=true; fi
  # The core's tests (check-core: scripts/check.sh's core-tests, in slices on Linux runners): for a change to what
  # they read, as check.sh says it (its core_test_paths, read from there), to the check itself, or to CI's own files.
  core_tests=false
  core_test_paths=$_plan_core_test_paths
  if has "$core_test_paths" || has '^scripts/check\.sh$' || has_but '^\.github/' '^\.github/workflows/(mbui-|preview\.yml$|cache-prune\.yml$|side\.yml$|main-natives-linux\.yml$|pion-(ui|station|station-main|updater)\.yml$)'; then core_tests=true; fi
  # Exercise the GitHub-hosted web and Mac release paths, without secrets or publishing, when their CI changes.
  release_smoke=false
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && { [ "${GITHUB_EVENT_NAME:-}" = workflow_dispatch ] || has '^(\.github/workflows/pipeline\.yml$|\.github/deploy\.sh$|\.github/actions/(setup|natives|pion-ui)/|scripts/release\.sh$)'; }; then release_smoke=true; fi
  # The checks only a Mac can run (check-mac: Swift's still.fail Helper, the iOS app's product test, and the launcher's
  # tests on macOS, whose own code there finds a front
  # left from before by proc_listpids and KERN_PROCARGS2; `check` runs them on Linux): only when one of them or CI's
  # own files changed.
  check_mac=false
  if has '^(station/native/helper/|station/native/launcher/|vendor/(PermissionFlow|serve-sim)/|pion/app/scripts/(ios-product-test\.(sh|m)|ios-bundle\.sh)$|pion/app/native/apple_product\.h$|pion/app/ios/)' || has_but '^\.github/' '^\.github/workflows/(mbui-|preview\.yml$|cache-prune\.yml$|side\.yml$|main-natives-linux\.yml$|pion-(ui|station|station-main|updater)\.yml$)'; then check_mac=true; fi
  # Queue the Rust test shards when their sources, vendored crates or build setup changed.
  check_rust=false
  if has '^(station/native/(launcher|runner|mesh|rescue|screen|screen-linux)/|libs/mesh-transport/|client/(shell|iroh-wasm)/|client/Cargo\.(toml|lock)$|vendor/|\.github/actions/setup-(native-linux|linux|mac)/)'; then check_rust=true; fi
  # Run the Windows on ARM64 PowerShell installer tests when the test file itself changes (without triggering a station release on main).
  win_installer_test=false
  if has '^cloud/test/install-windows\.test\.ts$'; then win_installer_test=true; fi
  # Run the station host's tests on Windows (ui-windows, station-win-arm64) when only those tests change, which plan no
  # station (and release none on main).
  station_windows_test=false
  if has '^pion/station-host/(tests/windows_lifecycle\.mjs|host_upkeep/native/command_win_test\.c|host_runtime/native/tree_win_test\.c|host_main/native/identity_win_test\.c)$'; then station_windows_test=true; fi
  # Branch PR non-blocking signal: run side rigs + locks-moved suites when core-ts auth/host/protocol/lock/vault paths, station lock paths, or e2e harnesses change.
  # (a branch: the real core cold started under the pure-Pion web app, to its sign-in page: pipeline.yml's check-cold-start)
  cold_start=false
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && has '^(client/(core-ts|i18n)/|shared/|rules/js/|pion/app/(packages/|web/|pion\.(toml|lock)$|TOOLCHAIN$|scripts/(build-stillfail\.sh|cold-start-web\.mjs)$)|pion/ui/(packages/|pion\.(toml|lock)$)|pion/client-core/|scripts/plan\.sh$|\.github/workflows/pipeline\.yml$|\.github/actions/(setup|node)/)'; then cold_start=true; fi
  side_core=false
  if [ "${GITHUB_REF:-}" != refs/heads/main ] && has '^(client/core-ts/src/(hosts/|core\.ts$|core/|auth-gen\.ts$|client-auth\.ts$|store\.ts$|protocol\.ts$|topic-policy\.ts$|station/(calls|link)\.ts$|sync/cloud\.ts$|views/(lock|vault)\.ts$|personal-lock\.ts$|adb\.ts$|lock-.*\.ts$)|station/src/(mesh/(lock-.*|person-chains|device-keys)\.ts$|cloud/(log-keep|presence|person-sync|vault-lock)\.ts$)|pion/station-main/packages/station_cloud/src/(presence|person_sync|vault_lock)\.pion$|client/core-ts/e2e/|scripts/side\.sh$|scripts/e2e-local\.sh$)'; then side_core=true; fi
  # Keep mac-build on macOS when macOS-specific station startup or bundle layout inputs change.
  mac_build_macos=false
  if has '^(station/src/platform/|scripts/station-bundle\.sh$|bin/stillfail$|station/native/helper/|station/test/station-bundle-builders\.test\.ts$)'; then mac_build_macos=true; fi
  # macOS arm64 station-host gate (check, unit tests, host_main Mach-O build, and 14/14 host_upkeep contract).
  station_host_macos=false
  if has '^(pion/station-host/|pion/station/(TOOLCHAIN$|scripts/ensure-pionc\.sh$|packages/)|pion/station-main/|pion/rules/packages/|pion/base/packages/base_codec/|client/shell/|client/Cargo\.(toml|lock)$|libs/mesh-transport/|vendor/|scripts/native\.ts$|\.github/workflows/(pipeline|pion-station-main)\.yml$|\.github/actions/pion-cas/)'; then station_host_macos=true; fi
}

print() {
  {
    echo "range=$range"
    echo "parts=${static[*]-}"
    echo "static=$([ ${#static[@]} -gt 0 ] && echo true || echo false)"
    echo "api=$api"
    echo "relay=$relay"
    echo "station=$station"
    echo "android_beta=$android_beta"
    echo "mac_beta=$mac_beta"
    echo "mac_updater=$mac_updater"
    echo "win_beta=$win_beta"
    echo "windows_natives=$windows_natives"
    echo "launcher_windows=$launcher_windows"
    echo "station_tests=$station_tests"
    echo "core_tests=$core_tests"
    echo "release_smoke=$release_smoke"
    echo "check_mac=$check_mac"
    echo "check_rust=$check_rust"
    echo "win_installer_test=$win_installer_test"
    echo "station_windows_test=$station_windows_test"
    echo "side_core=$side_core"
    echo "cold_start=$cold_start"
    echo "mac_build_macos=$mac_build_macos"
    echo "station_host_macos=$station_host_macos"
  }
}

if [ -z "${PLAN_SOURCE:-}" ]; then
  changed=$(cat)
  range=${range:-}
  decide
  print
fi
