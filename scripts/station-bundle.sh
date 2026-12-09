#!/bin/sh
# Lays out the still.fail station's release in DIR/stillfail for PLATFORM (default darwin-arm64): the station in
# TypeScript (station/) with its native parts, prebuilt (scripts/native.ts: launcher, mesh, runner),
# and the version of the Node it runs on, which is not in it: the installer gets that once per version
# (scripts/node-dist.sh, cloud/src/install.ts) and links it at stillfail/node. scripts/release.sh packs it for
# install.sh. The layout:
#   stillfail/bin/stillfail                               (the command people and services run)
#   stillfail/bin/install.{zh,en}.sh                      (the installer the station updates itself by, verified with
#                                                          the release: scripts/installers.ts, scripts/release-sign.ts)
#   stillfail/mesh/target/release/stillfail-station       (the launcher, with the Rust station's command line and path:
#                                                          what the installer, bin/stillfail, the desktop app and
#                                                          services run)
#   stillfail/station/{main.js, built workers and assets, mesh.node, stillfail-runner,
#                      stillfail-pion, stillfail-station-pion, stillfail-cli (pion/cli: each job's stillfail-job,
#                      and what bin/stillfail and bin/stillfail.cmd run),
#                      package.json, pion-rules/ (pion/rules/js)}
#                                                         (and on darwin-arm64 "still.fail Helper.app": the station's
#                                                          macOS app for what macOS grants §4;
#                                                          on win32-x64 and win32-arm64 stillfail-screen.exe: the desktop's screen,
#                                                          and agent-desktop.exe: its apps'
#                                                          accessibility trees, which the Helper carries on macOS)
#   stillfail/NODE_VERSION                                (the version of the Node it runs on: .node-version's)
#   stillfail/dist/admin/posthog.json                     (only the PostHog key the station reports errors with, when
#                                                          $STILLFAIL_POSTHOG names one: scripts/posthog-key.ts; the
#                                                          station finds its release as dist/admin's parent's parent)
#   stillfail/VERSION, BUILD, BUILT_AT                    (the commit; commits in its history; commit Unix ms timestamp)
# On darwin-arm64 the native parts are signed when $STILLFAIL_SIGN_STATION is set (the station release job).
# Its Node is the station's own: the agents' PATH never has it (a runtime installed with it would land there).
# On win32-x64 and win32-arm64 the executables are .exe, and the command is bin/stillfail.cmd (bin/stillfail.ps1 beside
# it for some); its installers are bin/install.{zh,en}.ps1. Every .exe, .dll and .node of it is checked to be for its machine
# (x64's or ARM64's) and to need no Visual C++ redistributable (scripts/native.ts check-win), agent-desktop.exe (its
# upstream's MSVC build) apart. On win32-arm64 the runner's ghostty-vt.dll is beside it (scripts/native.ts withGhosttyVt).
# STILLFAIL_STATION_BUILT=1: dist/admin and station/dist were built by the caller already (scripts/release.sh, once for
# the platforms it bundles side by side), used as they are.
#   station-bundle.sh DIR [darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?usage: station-bundle.sh DIR [PLATFORM]}
platform=${2:-darwin-arm64}
case "$platform" in
  darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64) ;;
  *) echo "no such platform: $platform" >&2; exit 1 ;;
esac
# Written afresh here, so a release never carries what an older build left in dist/admin (its page), nor an old key.
[ "${STILLFAIL_STATION_BUILT:-}" = 1 ] || node "$root/scripts/posthog-key.ts" >&2
native() { node "$root/scripts/native.ts" file "$1" "$platform"; }
win=; case "$platform" in win32-*) win=1 ;; esac
x=; [ -z "$win" ] || x=.exe
launcher="$(native launcher)"
mesh="$(native mesh)"
runner="$(native runner)"
rescue="$(native rescue)"
cli="$(native cli)"
helper=; [ "$platform" = darwin-arm64 ] && helper="$(native helper)"
# The multi-call Pion binary (`stillfail-station-pion`, also serving `stillfail-pion` reader/builder/mesh-front modes).
station_pion="$(native station-pion)"
screen=; [ -z "$win" ] || screen="$(native screen)"
screen_linux=; case "$platform" in linux-*) screen_linux="$(native screen-linux)" ;; esac
tree=; [ -z "$win" ] || tree="$(native agent-desktop)"
# The build's output is the complete set of station files for this release, not a previous build's leftover workers.
if [ "${STILLFAIL_STATION_BUILT:-}" != 1 ]; then
  rm -rf "$root/station/dist"
  (cd "$root/station" && pnpm run build:node >&2)
fi
app="$out/stillfail"
rm -rf "$app"
mkdir -p "$app/bin" "$app/mesh/target/release" "$app/dist" "$app/station" "$app/rescue"
if [ -n "$win" ]; then
  cp "$root/bin/stillfail.cmd" "$root/bin/stillfail.ps1" "$app/bin/"
else
  cp "$root/bin/stillfail" "$app/bin/"
fi
node "$root/scripts/installers.ts" "$app/bin" "$platform"
cp -R "$root/dist/admin" "$app/dist/admin"
cp "$launcher" "$app/mesh/target/release/stillfail-station$x"
# And on Windows the launcher with no window beside it (what install.ps1's scheduled task runs; scripts/native.ts keeps
# it in the launcher's artifact).
[ -z "$win" ] || cp "$(dirname "$launcher")/stillfail-station-w.exe" "$app/mesh/target/release/"
cp "$mesh" "$runner" "$app/station/"
[ "$platform" != win32-arm64 ] || cp "$(dirname "$runner")/ghostty-vt.dll" "$app/station/"
cp "$rescue" "$app/rescue/stillfail-rescue$x"
cp "$station_pion" "$app/station/"
cp "$cli" "$app/station/"
# Unix ships `stillfail-pion` as a symlink to the multi-call `stillfail-station-pion` binary (0 extra bytes);
# Windows resolves `stillfail-station-pion.exe` directly in mb-reader.ts because zip does not preserve symlinks.
[ -n "$win" ] || ln -sf stillfail-station-pion "$app/station/stillfail-pion"
[ -z "$helper" ] || cp -R "$helper" "$app/station/"
[ -z "$screen" ] || cp "$screen" "$app/station/"
[ -z "$screen" ] || [ ! -f "$(dirname "$screen")/stillfail-screen-svc.exe" ] || cp "$(dirname "$screen")/stillfail-screen-svc.exe" "$app/station/"
[ -z "$screen_linux" ] || cp "$screen_linux" "$app/station/"
[ -z "$tree" ] || cp "$tree" "$app/station/"
# macOS asks "find devices on local networks?" (the mesh's mDNS) for the launcher: Node and everything it starts are
# its. Ad hoc, the grant was its hash's: each new launcher asked again, and every Node it started while unanswered put
# up one more. The station release job signs the native parts ($STILLFAIL_SIGN_STATION: .github/sign-station.sh), so
# a grant stays. Not signed is a warning, not a release missed: they are put again as they were (ad hoc), which works.
if [ "$platform" = darwin-arm64 ] && [ -n "${STILLFAIL_SIGN_STATION:-}" ]; then
  # The Helper's agent-desktop before the Helper, which seals it.
  hm="$app/station/still.fail Helper.app/Contents/MacOS"
  sh "$root/.github/sign-station.sh" "$app/mesh/target/release/stillfail-station" fail.still.station \
    "$app/station/$(basename "$runner")" fail.still.runner "$app/station/$(basename "$mesh")" fail.still.mesh \
    "$app/rescue/stillfail-rescue" fail.still.rescue \
    "$app/station/stillfail-station-pion" fail.still.station-pion "$app/station/stillfail-cli" fail.still.cli \
    "$hm/agent-desktop" fail.still.agent-desktop "$hm/agent-desktop-macos-helper" fail.still.agent-desktop-macos-helper \
    "$app/station/still.fail Helper.app" fail.still.helper >&2 ||
    { echo "::warning::the station's native parts were not signed (.github/sign-station.sh): ad hoc" >&2
      cp "$launcher" "$app/mesh/target/release/stillfail-station"; cp "$mesh" "$runner" "$station_pion" "$cli" "$app/station/"; cp "$rescue" "$app/rescue/stillfail-rescue"
      rm -rf "$app/station/still.fail Helper.app"; cp -R "$helper" "$app/station/"; }
fi
# Copy all files produced by the station build, including workers in new directories. Naming individual workers here
# left workspace activity, chat export and sign-in recovery without their programs in released stations.
cp -R "$root/station/dist/." "$app/station/"
# The lock's and vault's rules in Pion (pion/rules/js: its wrapper, runtime and Wasm), which main.js loads beside it
# only under STILLFAIL_RULES_MODE shadow or pion (shared/rules-runtime.ts PION_RULES_AT): the whole directory, so a
# file the wrapper comes to load beside it is never left out.
mkdir -p "$app/station/pion-rules"
cp -R "$root/pion/rules/js/." "$app/station/pion-rules/"
case "$platform" in linux-*) ;; *) rm -f "$app/station/linux-portal.py" "$app/station/linux-x11.py" "$app/station/linux-gamepad.py" ;; esac
# The bundle is an ES module: said, so Node neither guesses nor takes the type of a package.json above the release
# (the Electron app had one around the station it carried: every command warned).
printf '{"type":"module"}\n' > "$app/station/package.json"
# The Node it runs on, every release and CI alike (.node-version): what the tests ran on.
cp "$root/.node-version" "$app/NODE_VERSION"
git -C "$root" rev-parse HEAD > "$app/VERSION"
git -C "$root" rev-list --count HEAD > "$app/BUILD"
printf '%s000\n' "$(git -C "$root" show -s --format=%ct HEAD)" > "$app/BUILT_AT"
[ -z "$win" ] || node "$root/scripts/native.ts" check-win "$app" "$platform" --redist agent-desktop.exe >&2
