// The still.fail station's installer, served at /install.sh: `curl -fsSL <origin>/install.sh | sh -s -- <token>` on the
// machine that is to be a station. It gets the release for the machine (scripts/release.sh put it in the releases
// bucket, served at /releases/<file>), puts it in ~/.stillfail/app (the data around it stays), links `stillfail` into
// ~/.local/bin, joins the workspace the token is for (a station already in one
// stays in it and joins this one beside it, `enroll --stay`), and runs the station as
// a service of the user (launchd), started at login and again if it stops. Claude Code and Codex are the machine's own:
// it says how to get them when they are missing.
// On Linux the service is a systemd user service (lingering, so it runs with no one logged in); with no user systemd
// (a container, another init) the station is started in the background, and said not to come back after a reboot.
// In still.fail's own container (station/docker: STILLFAIL_CONTAINER set) the container's entrypoint runs the station
// and starts it again whenever it ends, once no install holds run/install.lock: the installer starts nothing there,
// and a restart only ends the running station (an update hands over in place as anywhere else).
// Without a token, on a station already in a workspace, it updates the station (`stillfail update` runs it so). An update
// does not stop the agents when it can help it: with the service's definition unchanged, the running station hands
// over to the new release in its own process (SIGUSR2, the Rust station's main.rs), turns, runtimes and jobs going on;
// else, or if that fails, the station is first drained (SIGUSR1: it says when it may be stopped; the TS station at
// once, its turns handed over to the next start; the Rust one once no turn runs), then restarted. A station older than these says neither (no run/station.json): it is restarted as before.
// The service's PATH is the caller's (the agents are found on it), so it is not what makes a definition "changed": an
// update from another shell (an agent's, the station's own) would never hand over. Started from inside the station (an
// agent's turn, a job), a restart goes on in the background, apart from the caller: the drain waits for the caller's
// own turn to end, which does not end while it waits. A station already on this release is left as it is.

import { tr, type Lang } from "./i18n.ts";
import { PRODUCTS } from "../../client/i18n/brand.ts";
import { TUI_ARCHIVE, TUI_FEED } from "./install-tui.ts";
export { tuiInstallScript } from "./install-tui.ts";

/**
 * The installer for a still.fail cloud at `origin`, getting the release of `channel` by default: the stable one, or the
 * test channel's (beta/, scripts/release.sh --beta). STILLFAIL_CHANNEL where it runs says otherwise.
 */
export function installScript(origin: string, channel: "stable" | "beta" = "stable", lang: Lang = "zh"): string {
  return script((key, args) => tr(lang, key, args)).replaceAll("__ORIGIN__", origin).replaceAll("__CHANNEL__", channel).replaceAll("__LANG__", lang).replace("__PRODUCTS__", () => productCases()).replaceAll("__ALL_PRODUCTS__", () => allProducts());
}

/** The installer's `case "$origin"` for each product other than still.fail (client/i18n/brand.ts): its id and reverse
 * domain, for a cloud on its domains or under them, a port or none. */
function productCases(): string {
  return PRODUCTS.map(({ zones, product }) => {
    const hosts = zones.flatMap((zone) => [`*://${zone}`, `*://${zone}:*`, `*://*.${zone}`, `*://*.${zone}:*`]);
    return `  ${hosts.join("|")}) product=${product.id} reverse=${product.reverse} ;;`;
  }).join("\n");
}

/** Every product's id and reverse domain, still.fail's first, as the installer's \`id:reverse\` words: the services
 * one data directory may have been given. */
function allProducts(): string {
  return ["stillfail:fail.still", ...PRODUCTS.map(({ product }) => `${product.id}:${product.reverse}`)].join(" ");
}

/**
 * The installer a release carries (bin/install.<lang>.sh, scripts/installers.ts), for the station that runs it to update
 * itself (station/src/updates/updates.ts): this one, its cloud the one the station names (STILLFAIL_ORIGIN).
 */
export const bundledInstallScript = (lang: Lang) => installScript("$STILLFAIL_ORIGIN", "stable", lang).replace('origin="$STILLFAIL_ORIGIN"', 'origin="${STILLFAIL_ORIGIN:?}"');

/**
 * A release's file, as the bucket keeps it: stillfail-station-<platform>.tar.gz (and .tar.xz for smaller fresh
 * installs). Windows' is a zip (install-windows.ts).
 */
export const RELEASE_FILE = /^(stillfail-station-(darwin-arm64|linux-x64|linux-arm64)\.tar\.(gz|xz)|stillfail-station-win32-(x64|arm64)\.zip)$/;

/** The test channel's release (scripts/release.sh --beta), until promoted to the stable name. */
export const BETA_RELEASE_FILE = /^beta\/stillfail-station-((darwin-arm64|linux-x64|linux-arm64)\.tar\.(gz|xz)|win32-(x64|arm64)\.zip)$/;

/**
 * The station's releases kept each under a name of its own (scripts/release-deltas.ts: the release before is what a
 * delta is made from, and the names above are put over each release), by channel, build and sha256; and the deltas to
 * each from the builds before it, which station.json and station-beta.json offer (station/src/updates/release.ts).
 */
export const STATION_ARCHIVE = /^station\/archive\/(stable|beta)\/[0-9]+-[0-9a-f]{64}-((darwin-arm64|linux-x64|linux-arm64)\.tar\.gz|win32-(x64|arm64)\.zip|(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64)\.from-[0-9]+-[0-9a-f]{16}\.delta)$/;

/** The station's signed included-changes manifests (scripts/release-included.ts). */
export const STATION_INCLUDED = /^station\/included\/[0-9]+-[0-9a-f]{16}\.json$/;

/**
 * The Node a release runs on (its NODE_VERSION file says the version), kept apart from it, once per version (scripts/node-dist.sh):
 * the installer gets it when the machine has none of that version yet, with its sha256 to check it by.
 */
export const NODE_FILE = /^node\/node-v[0-9]+\.[0-9]+\.[0-9]+-((darwin-arm64|linux-x64|linux-arm64)\.tar\.gz|win-(x64|arm64)\.zip)(\.sha256)?$/;

/**
 * The apps' builds, as scripts/release.sh puts them beside the station's: what each app's updater reads for the
 * latest (the desktop app's electron-updater), and the files it names.
 */
const APP_FILES: [RegExp, string][] = [
  // The site's film (on it 2026-10-28 to 10-29; a page built then still asks for it), too large for the site's own files.
  [/^site\/film-[a-z]+-[0-9]+\.mp4$/, "video/mp4"],
  // The station's latest release, for stations to say a newer one is out.
  [/^station\.json$/, "application/json"],
  // Independent slow release channel for `stillfail-rescue` (scripts/release.sh rescue, scripts/release-sign.ts rescue).
  [/^rescue\.json$/, "application/json"],
  [/^rescue\/stillfail-rescue-[0-9.]+-(darwin-arm64|linux-x64|linux-arm64)$/, "application/octet-stream"],
  [/^rescue\/stillfail-rescue-[0-9.]+-win32-(x64|arm64)\.exe$/, "application/vnd.microsoft.portable-executable"],
  // The test channel's (scripts/release.sh --beta): the station's latest, and the beta apps' (fail.still.desktop.beta,
  // fail.still.android.beta, apps of their own beside the released ones): the desktop one's feed (electron-updater's
  // channel stillfail-beta) and the Android one's, with the builds they name (stillfail-beta-…).
  [/^station-beta\.json$/, "application/json"],
  [/^desktop\/stillfail-beta-mac\.yml$/, "text/yaml; charset=utf-8"],
  [/^desktop\/stillfail-beta\.yml$/, "text/yaml; charset=utf-8"],
  [/^android\/beta\/latest\.json$/, "application/json"],
  [/^desktop\/stillfail-mac\.yml$/, "text/yaml; charset=utf-8"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.zip$/, "application/zip"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.dmg$/, "application/x-apple-diskimage"],
  // The Mac app's own updater's feeds, stable and beta (it is mbui's, apps/mbui, in the Electron app's place:
  // scripts/release.sh desktop; an AppRelease naming the zip above, which stillfail(-beta)-mac.yml names too).
  [/^mac\/(beta\/)?latest\.json$/, "application/json"],
  // Its blockmap, for the updater to download only what changed since the zip it has (releases.ts).
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-arm64-mac\.zip\.blockmap$/, "application/octet-stream"],
  // The Windows app's: its feed for an installed Electron app's updater (electron-updater's, named by the channel
  // alone), its installer and, of the Electron app's own installers, their blockmaps.
  [/^desktop\/stillfail\.yml$/, "text/yaml; charset=utf-8"],
  // (x64's, and Windows on ARM64's: scripts/release.sh desktop-win-arm64, an app of the same name and id for that
  // machine, on feeds of its own; no Electron app was ever made for it, so no .yml or blockmap of its own)
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe$/, "application/vnd.microsoft.portable-executable"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-x64-win\.exe\.blockmap$/, "application/octet-stream"],
  // Its signature (scripts/release-sign.ts), which the app checks before installing it (scripts/release-sign.ts).
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe\.sig$/, "application/json"],
  // Their deltas from the builds before (scripts/release-deltas.ts; the feeds below offer them), and the Windows
  // installer's raw form, what later releases' deltas are made from.
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(arm64-mac\.zip|(x64|arm64)-win\.exe)\.from-[0-9]+\.delta$/, "application/octet-stream"],
  [/^desktop\/(stillfail|monoid)-(beta-)?[0-9.]+-(x64|arm64)-win\.exe\.raw\.zst$/, "application/zstd"],
  // It is mbui's (apps/mbui) in the Electron app's place (scripts/release.sh desktop-win): its own updater's feeds,
  // stable and beta (an AppRelease naming the installer above, its signed words in it), as the Mac's; ARM64's on
  // win-arm64/ (desktop-win-arm64).
  [/^win(-arm64)?\/(beta\/)?latest\.json$/, "application/json"],
  // The web app the beta Electron app took without a new app, until it was moved to mbui's (2026-10-26): its signed
  // feed and the archives it names.
  [/^desktop\/web\/stillfail-beta-web\.json$/, "application/json"],
  [/^desktop\/web\/stillfail-beta-web-[0-9.]+\.tar\.gz$/, "application/gzip"],
  [/^android\/latest\.json$/, "application/json"],
  // monoid's (release.sh --product monoid), in its own bucket: monoid(-beta)-<n>.apk.
  [/^android\/(stillfail|stillfail-beta|monoid|monoid-beta)-[0-9]+\.apk$/, "application/vnd.android.package-archive"],
  [/^android\/(stillfail|stillfail-beta|monoid|monoid-beta)-[0-9]+\.apk\.from-[0-9]+\.delta$/, "application/octet-stream"],
  // still.fail mbui (apps/mbui: the Android app in mbui, fail.still.mbui, a test app of its own; apps/mbui/scripts/beta.sh):
  // its feed and the builds it names.
  [/^android\/mbui\/latest\.json$/, "application/json"],
  [/^android\/stillfail-mbui-[0-9]+\.apk$/, "application/vnd.android.package-archive"],
  // and its macOS app (apps/mbui/scripts/mac-app.sh): the same kind of feed, the zips it names
  [/^mac\/mbui\/latest\.json$/, "application/json"],
  [/^mac\/stillfail-mbui-[0-9]+-arm64-mac\.zip$/, "application/zip"],
  // and its Windows app (apps/mbui/scripts/beta.sh win: its installer, signed; before 2026-10-26 the .exe with its DLLs
  // and core.hbc, zipped)
  // (and for ARM64: its own feed, win-arm64/mbui, its installers beside x64's)
  [/^win(-arm64)?\/mbui\/latest\.json$/, "application/json"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe$/, "application/vnd.microsoft.portable-executable"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe\.from-[0-9]+\.delta$/, "application/octet-stream"],
  [/^win\/stillfail-mbui-[0-9]+-(x64|arm64)-win\.exe\.raw\.zst$/, "application/zstd"],
  [/^win\/stillfail-mbui-[0-9]+-x64-win\.zip$/, "application/zip"],
  // and its Linux app (apps/mbui/scripts/beta.sh linux: the program with its engine, shell and core.hbc, and its installer),
  // each machine's builds a feed of their own (x64's linux/mbui, arm64's linux-arm64/mbui)
  [/^linux(-arm64)?\/mbui\/latest\.json$/, "application/json"],
  [/^linux\/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz$/, "application/gzip"],
  [/^linux\/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz\.from-[0-9]+\.delta$/, "application/octet-stream"],
  // The faces the apps offer beside the system's (scripts/fonts.py): a page's stylesheet and its woff2
  // slices, the Android app's gzipped files; each version in a folder of its own, never changed.
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/font\.css$/, "text/css; charset=utf-8"],
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/[a-z0-9-]+\.woff2$/, "font/woff2"],
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/[a-z0-9]+\.ttf\.gz$/, "application/gzip"],
  // and its preview: the characters of the fonts page alone, for the face to be shown before it is fetched.
  [/^fonts\/[a-z][a-z0-9-]{0,31}\/[0-9.]+\/preview-[0-9a-f]{8}\.ttf$/, "font/ttf"],
  // The iroh-relay still.fail's relays on machines of their own (Beijing's, Hong Kong's) run, built from the iroh the
  // station pins (.github/workflows/relay.yml), named by that commit; cloud/relay-update.sh puts it on a relay.
  [/^relay\/iroh-relay-[0-9a-f]{40}-linux-x64$/, "application/octet-stream"],
  // The DHT node beside it (same workflow), named by its source's tree; cloud/dht-node-update.sh puts it on a relay.
  [/^relay\/dht-node-[0-9a-f]{40}-linux-x64$/, "application/octet-stream"],
  // The native parts published to the releases bucket's natives/ store (scripts/native.ts prebuild and main's
  // --publish-store: Windows/Linux/Android/Apple/iOS parts), each named by the hash of what it is made of.
  [/^natives\/[a-z][a-z0-9-]{0,31}-(darwin-arm64|linux-x64|linux-arm64|win32-x64|win32-arm64|wasm32|android-arm64|ios-arm64|ios-sim-arm64)-[0-9a-f]{24}\.tar\.gz$/, "application/gzip"],
];

/**
 * The files every cloud made of this code serves alike, its stations' and not its apps': the station's releases and
 * feeds, the Monoid TUI, the stations' Node, the faces, the prebuilt native parts and the relay. A cloud whose bucket holds its
 * own apps' builds alone (monoid's: RELEASES_UPSTREAM) reads these from still.fail's when it has none (releases.ts
 * upstreamRelease); never an app's feed or build, which would update its apps to another product's.
 */
/**
 * Monoid's L4ES system images, each build content-addressed by its file's sha256, which L4ES's nodes fetch from this
 * cloud's `/releases/` (scripts/l4es-image-put.ts): the station's (station/l4es, `.github/workflows/monoid-station-image.yml`,
 * with the manifest naming the one a new serverless station gets, l4es.ts `stationImage`), and the relay's and the TCP
 * entry's (cloud/l4es, put by hand).
 */
export const L4ES_IMAGE = /^l4es\/monoid-(station|relay|entry)-[0-9a-f]{64}\.erofs\.zst$/;
export const L4ES_IMAGE_MANIFEST = "l4es/monoid-station.json";

export function sharedRelease(file: string): boolean {
  if (TUI_FEED.test(file) || TUI_ARCHIVE.test(file)) return true;
  if (L4ES_IMAGE.test(file) || file === L4ES_IMAGE_MANIFEST) return true;
  return RELEASE_FILE.test(file) || BETA_RELEASE_FILE.test(file) || STATION_ARCHIVE.test(file) || STATION_INCLUDED.test(file) || NODE_FILE.test(file) || /^(station(-beta)?|rescue)\.json$|^(fonts|natives|relay|rescue)\//.test(file);
}

/** The content type a file of the releases bucket is served with; null for a name that is not one of its files. */
export function releaseType(file: string): string | null {
  if (TUI_FEED.test(file)) return "application/json";
  if (TUI_ARCHIVE.test(file)) return "application/gzip";
  if (L4ES_IMAGE.test(file)) return "application/zstd";
  if (file === L4ES_IMAGE_MANIFEST) return "application/json";
  const archive = file.endsWith(".zip") ? "application/zip" : file.endsWith(".tar.xz") ? "application/x-xz" : "application/gzip";
  if (RELEASE_FILE.test(file) || BETA_RELEASE_FILE.test(file)) return archive;
  if (STATION_ARCHIVE.test(file)) return file.endsWith(".delta") ? "application/octet-stream" : archive;
  if (STATION_INCLUDED.test(file)) return "application/json";
  if (NODE_FILE.test(file)) return file.endsWith(".sha256") ? "text/plain; charset=utf-8" : archive;
  return APP_FILES.find(([name]) => name.test(file))?.[1] ?? null;
}

// A variable is always braced where words follow it ("\${app}（…）"): sh may take the first byte of a non-ASCII
// character for part of its name, and set -u stops the script there.
// What it says is in the language it was asked for (?lang=, Accept-Language); `say` gives it, with what the shell puts
// in ($names, $(commands)) given as arguments.
const script = (say: (key: string, args?: Record<string, string>) => string) => `#!/bin/sh
# Installs the still.fail station on this machine and joins it to a workspace in still.fail cloud:
#   curl -fsSL __ORIGIN__/install.sh | sh -s -- <token> [<lock>] [rig:<person>]
# <lock>: the workspace lock's hash the station pins (a locked workspace's command gives it).
# rig:<person>: the machine joins as a rig (a station that only runs tasks), its person's own lock's hash pinned (a rig's command gives it).
# STILLFAIL_CHANNEL=beta gets the test channel's release (stable: the usual one); this copy defaults to __CHANNEL__.
# The token comes from 「添加 station」 in still.fail. Running it again updates it and keeps its data (~/.stillfail).
set -eu
origin="__ORIGIN__"
token="\${1:-}"
token_file="\${STILLFAIL_ENROLL_TOKEN_FILE:-}"
if [ -n "$token_file" ]; then
  if [ -n "$token" ] || [ ! -s "$token_file" ] || [ ! -r "$token_file" ]; then
    echo "Provide a readable enrollment token file or a positional token." >&2
    exit 2
  fi
fi
lock="\${2:-}"
rig="\${3:-}"
case "$lock" in rig:*) rig="$lock" lock="" ;; esac
# The product its cloud is (client/i18n/brand.ts): another product's station has a data directory, a command and a
# service of its own beside still.fail's on the same machine (monoid's: ~/.monoid, \`monoid\`, build.monoid.station).
product=stillfail reverse=fail.still
case "$origin" in
__PRODUCTS__
esac
# The data: $STILLFAIL_DATA, else ~/.stillfail.
data="\${STILLFAIL_DATA:-$HOME/.$product}"
cur="$data"
# Where the update is, for the station to show on its pages: download, handoff, drain,
# restart. Only for a station that is there to read it.
step() { [ -d "$cur/run" ] && printf '%s\n' "$1" > "$cur/run/update.step" 2>/dev/null || true; }
# A station already in a workspace is only updated: no token, and it stays the same station.
if [ -z "$token" ] && [ -z "$token_file" ] && [ ! -f "$cur/mesh/cloud.json" ]; then
  echo "${say("cloud.install.usage", { origin: "$origin" })}" >&2
  echo "${say("cloud.install.updateNoToken")}" >&2
  exit 2
fi
os=$(uname -s)
case "$os-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 ;;
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
  *) echo "${say("cloud.install.unsupported", { machine: "$(uname -s) $(uname -m)" })}" >&2; exit 1 ;;
esac
# Windows' Linux (WSL): its PATH carries Windows' own directories (/mnt/c/…), whose programs are not the agents'; its
# systemd is off unless /etc/wsl.conf turns it on; and it runs only while Windows keeps it up (keep_wsl).
wsl=""
[ "$os" = Linux ] && grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null && wsl=yes
app="$data/app"
unit_dir="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
# Whether this install manages an OS service (launchd on macOS, user systemd on Linux).
# In still.fail's container (STILLFAIL_CONTAINER set), the container's entrypoint supervises both the station and
# rescue, so neither service manager is queried or touched even when launchctl or systemctl is on PATH.
use_launchd() { [ -z "\${STILLFAIL_CONTAINER:-}" ] && [ "$os" = Darwin ]; }
user_systemd() { [ -z "\${STILLFAIL_CONTAINER:-}" ] && [ "$os" != Darwin ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }
# Paths and PATH are XML text in a plist: an ampersand or angle bracket in either must survive launchd's parser.
xml() { printf '%s' "$1" | sed -e 's/&/\\&amp;/g' -e 's/</\\&lt;/g' -e 's/>/\\&gt;/g'; }
# One service runs a data directory, whichever cloud updates it. A data directory of its own (Monoid Machine's
# /data/station, its stillfail-station.service with the machine's own settings beside it) keeps the service it has
# when it moves to another product's cloud: one of that product's beside it would run the same data, the two taking
# its lock in turn. The products' own homes (~/.stillfail, ~/.monoid) are each their product's. Any other product's
# service found running this data is a duplicate, taken away below.
svc_dup=""
user_systemd && svc_dup=yes
owns() {
  if use_launchd; then
    grep -qF "<key>STILLFAIL_DATA</key><string>$(xml "$data")</string>" "$HOME/Library/LaunchAgents/$2.station.plist" 2>/dev/null
  else
    [ -n "$svc_dup" ] && grep -qxF "Environment=STILLFAIL_DATA=$data" "$unit_dir/$1-station.service" 2>/dev/null
  fi
}
owners="" svc_owner=""
for pr in __ALL_PRODUCTS__; do
  owns "\${pr%%:*}" "\${pr#*:}" && owners="$owners $pr"
  [ "$data" != "$HOME/.\${pr%%:*}" ] || svc_owner=$pr
done
if [ -z "$svc_owner" ]; then
  case "$owners " in
    *" stillfail:fail.still "*) svc_owner=stillfail:fail.still ;;
    " "?*) svc_owner=\${owners# }; svc_owner=\${svc_owner%% *} ;;
    *) svc_owner="$product:$reverse" ;;
  esac
fi
product=\${svc_owner%%:*} reverse=\${svc_owner#*:}
dup_products=""
for pr in $owners; do [ "$pr" = "$svc_owner" ] || dup_products="$dup_products $pr"; done
label="$reverse.station"
plist="$HOME/Library/LaunchAgents/$label.plist"
unit="$product-station.service"
rescue_label="$reverse.rescue"
rescue_plist="$HOME/Library/LaunchAgents/$rescue_label.plist"
rescue_unit="$product-rescue.service"
rescue_dir="$data/rescue"
rescue_bin="$rescue_dir/bin/current/stillfail-rescue"
# Every directory the install writes in is checked before anything is downloaded or joined: one a sudo made root's
# (~/.config after a \`sudo\` command made it, mkdir's "Permission denied" at the service once the machine had joined,
# 2026-11-17) stops it here with the command that gives it back. Not run as root instead: the station is the user's,
# its service a user service, and the agents run as the user.
unwritable=""
writable() {
  w_dir=$1
  while [ ! -e "$w_dir" ]; do w_dir=$(dirname "$w_dir"); done
  [ -d "$w_dir" ] && [ -w "$w_dir" ] || unwritable="$w_dir"
}
writable "$data"
writable "$HOME/.local/bin"
if use_launchd; then writable "$(dirname "$plist")"; elif user_systemd; then writable "$unit_dir"; fi
if [ -n "$unwritable" ]; then
  owner=$(ls -ld "$unwritable" | awk '{print $3}')
  me=$(id -un)
  echo "${say("cloud.install.unwritable", { dir: "${unwritable}", owner: "${owner}", user: "${me}" })}" >&2
  exit 1
fi
# WSL keeps a distribution up only while something of Windows' holds it (a terminal, a wsl.exe): with none, its
# services stop with it, and it does not start with Windows. So a wsl.exe that holds it, hidden, started at each
# Windows sign-in from the user's Startup folder ($keeper, a script for wscript) and now. Through WSL's interop
# (cmd.exe, wscript.exe on its PATH): none from a station's own update (no terminal of Windows' there; done before).
keeper_sleep=3153600000
keep_wsl() {
  [ -n "\${WSL_DISTRO_NAME:-}" ] && command -v wslpath >/dev/null 2>&1 && command -v cmd.exe >/dev/null 2>&1 || return 1
  appdata=$(cd / && cmd.exe /c "echo %APPDATA%" 2>/dev/null | tr -d '\\r')
  case "$appdata" in ?:\\\\*) ;; *) return 1 ;; esac
  startup="$(wslpath -u "$appdata")/Microsoft/Windows/Start Menu/Programs/Startup"
  [ -d "$startup" ] || return 1
  keeper="$startup/$product-station-$WSL_DISTRO_NAME.vbs"
  keeper_win=$(wslpath -w "$keeper")
  printf 'CreateObject("WScript.Shell").Run "wsl.exe -d ""%s"" --exec sleep %s", 0, False\\r\\n' "$WSL_DISTRO_NAME" "$keeper_sleep" > "$keeper" || return 1
  pgrep -fx "sleep $keeper_sleep" >/dev/null 2>&1 || (cd / && cmd.exe /c wscript.exe "$keeper_win" >/dev/null 2>&1) || return 1
}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

channel="\${STILLFAIL_CHANNEL:-__CHANNEL__}"
# (Said once: not again by the release's own installer, handed the download below.)
case "$channel" in
  beta) release="beta/stillfail-station-$platform.tar.gz"; [ -n "\${STILLFAIL_INSTALLER_HANDED:-}" ] || echo "${say("cloud.install.downloadBeta")}" ;;
  *) channel=stable; release="stillfail-station-$platform.tar.gz"; [ -n "\${STILLFAIL_INSTALLER_HANDED:-}" ] || echo "${say("cloud.install.download")}" ;;
esac
step download
# Downloads $1 to $2 (curl given the rest before them: how it shows its progress). On servers that support HTTP byte
# ranges with a strong ETag (app.still.fail's /releases/), files >= STILLFAIL_DOWNLOAD_MIN_PARALLEL (default 4 MiB) are
# split across STILLFAIL_DOWNLOAD_JOBS (default 4) parallel range requests; each chunk resumes from its partial file
# with If-Range on disconnect, never discarding downloaded bytes, and restarts cleanly if a new release changes the ETag
# mid-transfer. Smaller files and non-Range servers fall back to a single resumable stream. Retries use
# STILLFAIL_DOWNLOAD_PAUSES (seconds; default 1 2 4 4 8 8 10 10; a test's 0 0 0) for transient network/gateway errors
# (502/503/504, curl 5/6/7/16/18/28/35/52/55/56/92); 4xx/500 refusals fail immediately.
dl_size() { ( [ -f "$1" ] || { echo 0; exit 0; }; n=$({ wc -c < "$1"; } 2>/dev/null | tr -d ' \\t\\r\\n') || n=""; case "$n" in ''|*[!0-9]*) echo 0 ;; *) echo "$n" ;; esac ); }
dl_retryable() {
  case "$1:$2" in
    22:502|22:503|22:504|5:*|6:*|7:*|16:*|18:*|28:*|35:*|52:*|55:*|56:*|92:*) return 0 ;;
    *) return 1 ;;
  esac
}
dl_hdr_status() { [ -f "$1" ] || return 0; awk 'toupper($1) ~ /^HTTP\\// { c=$2 } END { if (c != "") print c }' "$1"; }
dl_hdr_total() {
  [ -f "$1" ] || return 0
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^content-range:[ \\t]*bytes[ \\t]+[0-9]+-[0-9]+\\/[0-9]+/ { sub(/^.*\\//, ""); sub(/[^0-9].*$/, ""); t=$0 } END { if (t != "") print t }'
}
dl_hdr_etag() {
  [ -f "$1" ] || return 0
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^etag:[ \\t]*/ { v=$0; sub(/^[^:]*:[ \\t]*/, "", v); sub(/[ \\t]*$/, "", v); e=v } END { if (e ~ /^"/) print e }'
}
dl_hdr_ranges() {
  [ -f "$1" ] || return 1
  tr -d '\\r' < "$1" | awk 'tolower($0) ~ /^accept-ranges:[ \\t]*bytes([ \\t]|$)/ { ok=1 } END { exit(ok ? 0 : 1) }'
}
dl_chunk() {
  dc_url=$1 dc_etag=$2 dc_start=$3 dc_end=$4 dc_dir=$5 dc_idx=$6 dc_pauses=$7
  dc_part="$dc_dir/part.$dc_idx"
  dc_seg="$dc_dir/seg.$dc_idx"
  dc_hdr="$dc_dir/hdr.$dc_idx"
  dc_rc="$dc_dir/rc.$dc_idx"
  dc_want=$((dc_end - dc_start + 1))
  dc_stalls=0
  while :; do
    dc_have=$(dl_size "$dc_part")
    if [ "$dc_have" -eq "$dc_want" ]; then echo 0 > "$dc_rc"; return 0; fi
    if [ "$dc_have" -gt "$dc_want" ]; then echo 18 > "$dc_rc"; return 1; fi
    dc_from=$((dc_start + dc_have))
    dc_rem=$((dc_want - dc_have))
    rm -f "$dc_seg" "$dc_hdr"
    if dc_code=$(curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 30 --max-filesize "$dc_rem" -D "$dc_hdr" -H "If-Range: $dc_etag" -r "\${dc_from}-\${dc_end}" -w '%{http_code}' "$dc_url" -o "$dc_seg" 2>/dev/null); then
      dc_status=0
    else
      dc_status=$?
    fi
    [ -n "$dc_code" ] && [ "$dc_code" != 000 ] || dc_code=$(dl_hdr_status "$dc_hdr")
    if [ "$dc_code" = 200 ]; then rm -f "$dc_seg" "$dc_hdr"; echo 200 > "$dc_rc"; return 1; fi
    dc_gained=0
    if [ "$dc_code" = 206 ] && [ -f "$dc_seg" ]; then
      dc_gained=$(dl_size "$dc_seg")
      if [ "$dc_gained" -gt 0 ]; then
        cat "$dc_seg" >> "$dc_part"
      fi
    fi
    rm -f "$dc_seg" "$dc_hdr"
    dc_have=$(dl_size "$dc_part")
    if [ "$dc_status" -eq 0 ] && [ "$dc_have" -eq "$dc_want" ]; then echo 0 > "$dc_rc"; return 0; fi
    if [ "$dc_status" -eq 0 ] && [ "$dc_have" -gt "$dc_want" ]; then echo 18 > "$dc_rc"; return 1; fi
    if [ "$dc_status" -ne 0 ] && ! dl_retryable "$dc_status" "$dc_code"; then
      echo "$dc_status" > "$dc_rc"; return 1
    fi
    if [ "$dc_gained" -gt 0 ]; then
      dc_stalls=0
      dc_wait=1
    else
      dc_stalls=$((dc_stalls + 1))
      dc_wait=""
      dc_n=0
      for dc_p in $dc_pauses; do
        dc_n=$((dc_n + 1))
        if [ "$dc_n" -eq "$dc_stalls" ]; then dc_wait=$dc_p; break; fi
      done
      if [ -z "$dc_wait" ]; then echo "\${dc_status:-18}" > "$dc_rc"; return 1; fi
    fi
    [ "$dc_wait" = 0 ] || sleep "$dc_wait"
  done
}
dl_single() {
  ds_url=$1 ds_out=$2 ds_etag=$3 ds_total=$4
  shift 4
  ds_pauses="\${STILLFAIL_DOWNLOAD_PAUSES-1 2 4 4 8 8 10 10}"
  ds_hdr="$tmp/dl-single.$$.hdr"
  ds_seg="$tmp/dl-single.$$.seg"
  ds_stalls=0
  ds_restarts=0
  ds_can_resume=""
  [ -z "$ds_etag" ] || ds_can_resume=yes
  while :; do
    ds_have=$(dl_size "$ds_out")
    if [ -n "$ds_total" ] && [ "$ds_have" -eq "$ds_total" ]; then rm -f "$ds_hdr" "$ds_seg"; return 0; fi
    rm -f "$ds_hdr" "$ds_seg"
    if [ "$ds_have" -gt 0 ] && [ -n "$ds_can_resume" ] && [ -n "$ds_etag" ]; then
      if ds_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$ds_hdr" -H "If-Range: $ds_etag" -C "$ds_have" -w '%{http_code}' "$ds_url" -o "$ds_seg"); then ds_status=0; else ds_status=$?; fi
      [ -n "$ds_code" ] && [ "$ds_code" != 000 ] || ds_code=$(dl_hdr_status "$ds_hdr")
      dl_last_code=$ds_code
      if [ "$ds_code" = 200 ] && [ "$ds_status" -eq 0 ]; then
        mv "$ds_seg" "$ds_out"
        rm -f "$ds_hdr"
        return 0
      fi
      if [ "$ds_code" = 200 ] || [ "$ds_status" -eq 33 ] || [ "$ds_code" = 416 ]; then
        # Representation changed mid-resume (If-Range mismatch: server sent 200 and curl -C exited 33) or range invalid.
        rm -f "$ds_out" "$ds_seg" "$ds_hdr"
        ds_can_resume=""
        ds_etag=""
        ds_total=""
        ds_restarts=$((ds_restarts + 1))
        if [ "$ds_restarts" -le 3 ]; then continue; fi
        return "\${ds_status:-18}"
      elif [ "$ds_code" = 206 ] && [ -f "$ds_seg" ]; then
        ds_gained=$(dl_size "$ds_seg")
        if [ "$ds_gained" -gt 0 ]; then cat "$ds_seg" >> "$ds_out"; fi
        rm -f "$ds_seg" "$ds_hdr"
        if [ "$ds_status" -eq 0 ]; then return 0; fi
        if [ "$ds_gained" -gt 0 ]; then
          ds_stalls=0
          echo "${say("cloud.install.downloadAgain", { seconds: "1" })}" >&2
          sleep 1
          continue
        fi
      else
        rm -f "$ds_seg" "$ds_hdr"
      fi
    else
      rm -f "$ds_out"
      if ds_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$ds_hdr" -w '%{http_code}' "$ds_url" -o "$ds_out"); then
        rm -f "$ds_hdr"
        dl_last_code=$ds_code
        return 0
      else
        ds_status=$?
      fi
      [ -n "$ds_code" ] && [ "$ds_code" != 000 ] || ds_code=$(dl_hdr_status "$ds_hdr")
      dl_last_code=$ds_code
      ds_gained=$(dl_size "$ds_out")
      ds_etag=$(dl_hdr_etag "$ds_hdr")
      # Resume only when a strong ETag is present so If-Range guarantees the same representation.
      if [ "$ds_code" = 200 ] && [ "$ds_gained" -gt 0 ] && [ -n "$ds_etag" ]; then
        ds_can_resume=yes
      else
        rm -f "$ds_out"
        ds_gained=0
        ds_etag=""
      fi
      if [ "$ds_gained" -gt 0 ] && dl_retryable "$ds_status" "$ds_code"; then
        ds_stalls=0
        echo "${say("cloud.install.downloadAgain", { seconds: "1" })}" >&2
        sleep 1
        continue
      fi
    fi
    rm -f "$ds_hdr" "$ds_seg"
    if ! dl_retryable "$ds_status" "$ds_code"; then
      rm -f "$ds_out"
      return "$ds_status"
    fi
    ds_stalls=$((ds_stalls + 1))
    ds_wait=""
    ds_n=0
    for ds_p in $ds_pauses; do
      ds_n=$((ds_n + 1))
      if [ "$ds_n" -eq "$ds_stalls" ]; then ds_wait=$ds_p; break; fi
    done
    if [ -z "$ds_wait" ]; then
      rm -f "$ds_out"
      return "$ds_status"
    fi
    echo "${say("cloud.install.downloadAgain", { seconds: "${ds_wait}" })}" >&2
    sleep "$ds_wait"
  done
}
dl_last_code=""
download() {
  dl_url=$1 dl_out=$2
  shift 2
  dl_last_code=""
  dl_pauses="\${STILLFAIL_DOWNLOAD_PAUSES-1 2 4 4 8 8 10 10}"
  dl_jobs="\${STILLFAIL_DOWNLOAD_JOBS:-4}"
  case "$dl_jobs" in ''|*[!0-9]*|0) dl_jobs=4 ;; esac
  dl_min_par="\${STILLFAIL_DOWNLOAD_MIN_PARALLEL:-4194304}"
  case "$dl_min_par" in ''|*[!0-9]*) dl_min_par=4194304 ;; esac
  dl_show_prog=""
  for dl_arg in "$@"; do [ "$dl_arg" = "--progress-bar" ] && dl_show_prog=yes; done
  if [ "$dl_jobs" -le 1 ]; then
    dl_single "$dl_url" "$dl_out" "" "" "$@"
    return $?
  fi
  for dl_round in 1 2 3; do
    dl_hdr="$tmp/dl-probe.$$.hdr"
    dl_probed=""
    dl_code=""
    dl_status=0
    for dl_pause in $dl_pauses last; do
      rm -f "$dl_hdr" "$dl_out"
      if dl_code=$(curl "$@" --connect-timeout 15 --speed-limit 1024 --speed-time 30 -D "$dl_hdr" -r 0-0 -w '%{http_code}' "$dl_url" -o "$dl_out"); then
        dl_status=0
        dl_probed=yes
        break
      else
        dl_status=$?
      fi
      [ -n "$dl_code" ] && [ "$dl_code" != 000 ] || dl_code=$(dl_hdr_status "$dl_hdr")
      dl_last_code=$dl_code
      rm -f "$dl_out" "$dl_hdr"
      if ! dl_retryable "$dl_status" "$dl_code"; then return "$dl_status"; fi
      [ "$dl_pause" != last ] || return "$dl_status"
      echo "${say("cloud.install.downloadAgain", { seconds: "${dl_pause}" })}" >&2
      sleep "$dl_pause"
    done
    [ -n "$dl_probed" ] || return "\${dl_status:-1}"
    dl_last_code=$dl_code
    if [ "$dl_code" != 206 ]; then
      rm -f "$dl_hdr"
      return 0
    fi
    dl_total=$(dl_hdr_total "$dl_hdr")
    dl_etag=$(dl_hdr_etag "$dl_hdr")
    rm -f "$dl_hdr"
    case "$dl_total" in ''|*[!0-9]*|0)
      rm -f "$dl_out"
      dl_single "$dl_url" "$dl_out" "" "" "$@"
      return $?
    ;; esac
    if [ "$dl_total" -eq 1 ]; then return 0; fi
    if [ -z "$dl_etag" ]; then
      # Without a strong ETag, never splice byte 0 with a later Range response: fetch one complete response.
      rm -f "$dl_out"
      dl_single "$dl_url" "$dl_out" "" "" "$@"
      return $?
    fi
    if [ "$dl_total" -lt "$dl_min_par" ]; then
      dl_single "$dl_url" "$dl_out" "$dl_etag" "$dl_total" "$@"
      return $?
    fi
    dl_pdir="$tmp/dl-parts.$$.$dl_round"
    rm -rf "$dl_pdir"
    mkdir -p "$dl_pdir"
    cp "$dl_out" "$dl_pdir/part.0"
    rm -f "$dl_out"
    dl_chunk_sz=$(( (dl_total + dl_jobs - 1) / dl_jobs ))
    dl_pids=""
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      dl_s=$((dl_i * dl_chunk_sz))
      dl_e=$((dl_s + dl_chunk_sz - 1))
      if [ "$dl_e" -ge "$dl_total" ]; then dl_e=$((dl_total - 1)); fi
      if [ "$dl_s" -le "$dl_e" ]; then
        dl_chunk "$dl_url" "$dl_etag" "$dl_s" "$dl_e" "$dl_pdir" "$dl_i" "$dl_pauses" &
        dl_pids="$dl_pids $!"
      fi
      dl_i=$((dl_i + 1))
    done
    dl_last_pct=""
    while :; do
      dl_alive=""
      for dl_pid in $dl_pids; do
        if kill -0 "$dl_pid" 2>/dev/null; then dl_alive=yes; break; fi
      done
      if [ -n "$dl_show_prog" ]; then
        dl_got=0
        for dl_f in "$dl_pdir"/part.* "$dl_pdir"/seg.*; do
          [ -f "$dl_f" ] || continue
          dl_sz=$(dl_size "$dl_f")
          dl_got=$((dl_got + \${dl_sz:-0}))
        done
        if [ "$dl_got" -gt "$dl_total" ]; then dl_got=$dl_total; fi
        dl_p10=$((dl_got * 1000 / dl_total))
        dl_pct="$((dl_p10 / 10)).$((dl_p10 % 10))%"
        if [ "$dl_pct" != "$dl_last_pct" ]; then
          dl_last_pct=$dl_pct
          printf '\\r  %s' "$dl_pct" >&2
        fi
      fi
      [ -n "$dl_alive" ] || break
      sleep 0.2 2>/dev/null || sleep 1
    done
    dl_etag_changed=""
    dl_fail=""
    for dl_pid in $dl_pids; do wait "$dl_pid" || true; done
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      dl_s=$((dl_i * dl_chunk_sz))
      if [ "$dl_s" -lt "$dl_total" ]; then
        dl_r=$(cat "$dl_pdir/rc.$dl_i" 2>/dev/null || echo 1)
        if [ "$dl_r" = 200 ]; then dl_etag_changed=yes
        elif [ "$dl_r" != 0 ]; then dl_fail=$dl_r; fi
      fi
      dl_i=$((dl_i + 1))
    done
    if [ -n "$dl_etag_changed" ]; then
      rm -rf "$dl_pdir"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      continue
    fi
    if [ -n "$dl_fail" ]; then
      rm -rf "$dl_pdir"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      return "$dl_fail"
    fi
    : > "$dl_out"
    dl_i=0
    while [ "$dl_i" -lt "$dl_jobs" ]; do
      if [ -f "$dl_pdir/part.$dl_i" ]; then cat "$dl_pdir/part.$dl_i" >> "$dl_out"; fi
      dl_i=$((dl_i + 1))
    done
    rm -rf "$dl_pdir"
    if [ "$(dl_size "$dl_out")" -ne "$dl_total" ]; then
      rm -f "$dl_out"
      [ -z "$dl_show_prog" ] || printf '\\n' >&2
      return 18
    fi
    [ -z "$dl_show_prog" ] || printf '\\r  100.0%%\\n' >&2
    return 0
  done
  return 18
}
sha256_of() { { shasum -a 256 "$1" 2>/dev/null || sha256sum "$1"; } | cut -d' ' -f1; }
# Prefer .tar.xz on fresh installs (no pinned .tar.gz hash) when tar can extract it (macOS bsdtar natively, Linux with xz);
# fall back to .tar.gz on 404.
can_xz=""
if [ -z "\${STILLFAIL_RELEASE_SHA256:-}" ]; then
  if [ "$os" = Darwin ] || command -v xz >/dev/null 2>&1; then can_xz=yes; fi
fi
# Handed a release already downloaded (by the installer of the release before, below, or by the station, which made it
# from a delta: station/src/updates/release.ts): taken, its directory removed.
case "\${STILLFAIL_ARCHIVE:-}" in
  */stillfail-handed.*/stillfail.tar.gz)
    mv "$STILLFAIL_ARCHIVE" "$tmp/stillfail.tar.gz"
    rm -rf "$(dirname "$STILLFAIL_ARCHIVE")" ;;
  *)
    if [ -n "$can_xz" ]; then
      if ! download "$origin/releases/\${release%.tar.gz}.tar.xz" "$tmp/stillfail.tar.gz" -fL --progress-bar; then
        if [ "\${dl_last_code:-}" = 404 ]; then
          download "$origin/releases/$release" "$tmp/stillfail.tar.gz" -fL --progress-bar
        else
          exit 1
        fi
      fi
    else
      download "$origin/releases/$release" "$tmp/stillfail.tar.gz" -fL --progress-bar
    fi ;;
esac
# A station updating itself says what the release must hash to, as its signed words say (station/src/updates/signed.ts):
# anything else is not installed.
if [ -n "\${STILLFAIL_RELEASE_SHA256:-}" ] && [ "$(sha256_of "$tmp/stillfail.tar.gz")" != "$STILLFAIL_RELEASE_SHA256" ]; then
  echo "${say("cloud.install.release.mismatch")}" >&2
  exit 1
fi
# Gzipped or not (tar finds out as it reads): what a station made from a delta is the tar itself, under the same name,
# and STILLFAIL_RELEASE_SHA256 then that tar's. Only an installer from this one on is handed one: the station that made
# it runs the installer it carries, which hands it on to the new release's own, with the same hash.
tar -xf "$tmp/stillfail.tar.gz" -C "$tmp"
# The release checked so is installed by its own installer (bin/install.<lang>.sh in it, scripts/installers.ts): what
# it does from here (its service, its handover) is the new release's, as the cloud's newest installer did it before.
lang="\${STILLFAIL_INSTALL_LANG:-__LANG__}"
if [ -n "\${STILLFAIL_RELEASE_SHA256:-}" ] && [ -z "\${STILLFAIL_INSTALLER_HANDED:-}" ] && [ -f "$tmp/stillfail/bin/install.$lang.sh" ]; then
  keep=$(mktemp -d "\${TMPDIR:-/tmp}/stillfail-handed.XXXXXX")
  mv "$tmp/stillfail.tar.gz" "$keep/stillfail.tar.gz"
  cp "$tmp/stillfail/bin/install.$lang.sh" "$keep/install.sh"
  rm -rf "$tmp"
  trap - EXIT
  STILLFAIL_ARCHIVE="$keep/stillfail.tar.gz" STILLFAIL_INSTALLER_HANDED=1 exec sh "$keep/install.sh" "$@"
fi
# Which channel the release came from, for the station.
printf '%s\n' "$channel" > "$tmp/stillfail/CHANNEL"

# The Node it runs on (NODE_VERSION: its version) is not in the release: kept apart in node/v<version> beside the data, once per
# version, and linked at <app>/node, where the launcher finds it (and a launcher of an older release handing over to
# this one: it looks there too). The machine's own Node does when it is that very version (another one is not what the
# station was tested on); else it is downloaded and checked. A release from before (Node in it, no NODE_VERSION) needs none.
node_dir=""
if [ -f "$tmp/stillfail/NODE_VERSION" ]; then
  node_version=$(cat "$tmp/stillfail/NODE_VERSION")
  node_dir="$cur/node/v$node_version"
  if [ ! -x "$node_dir/bin/node" ]; then
    # This install's own (the station's update and one asked for can run at once), not one of the v* the next one prunes.
    part="$cur/node/.part-v$node_version.$$"
    rm -rf "$part"
    mkdir -p "$part/bin"
    own=$(command -v node 2>/dev/null || true)
    # With the signed hash of the Node binary (STILLFAIL_NODE_SHA256), the machine's own only when it is that very one.
    if [ -n "$own" ] && [ "$("$own" -v 2>/dev/null)" = "v$node_version" ] && { [ -z "\${STILLFAIL_NODE_SHA256:-}" ] || [ "$(sha256_of "$own")" = "$STILLFAIL_NODE_SHA256" ]; }; then
      cp "$own" "$part/bin/node"
    elif [ -n "\${STILLFAIL_NODE_SHA256:-}" ]; then
      node_file="node-v$node_version-$platform.tar.gz"
      echo "${say("cloud.install.node.download", { version: "${node_version}" })}"
      if ! download "$origin/releases/node/$node_file" "$tmp/$node_file" -fL --progress-bar; then
        echo "${say("cloud.install.node.failed", { version: "${node_version}", origin: "${origin}" })}" >&2
        exit 1
      fi
      tar -xzf "$tmp/$node_file" -C "$part"
      if [ "$(sha256_of "$part/bin/node")" != "$STILLFAIL_NODE_SHA256" ]; then
        rm -rf "$part"
        echo "${say("cloud.install.node.mismatch", { version: "${node_version}" })}" >&2
        exit 1
      fi
    else
      node_file="node-v$node_version-$platform.tar.gz"
      echo "${say("cloud.install.node.download", { version: "${node_version}" })}"
      if ! download "$origin/releases/node/$node_file" "$tmp/$node_file" -fL --progress-bar || ! download "$origin/releases/node/$node_file.sha256" "$tmp/$node_file.sha256" -fsSL; then
        echo "${say("cloud.install.node.failed", { version: "${node_version}", origin: "${origin}" })}" >&2
        exit 1
      fi
      want=$(cut -d' ' -f1 < "$tmp/$node_file.sha256")
      got=$(sha256_of "$tmp/$node_file")
      if [ -z "$want" ] || [ "$want" != "$got" ]; then
        echo "${say("cloud.install.node.mismatch", { version: "${node_version}" })}" >&2
        exit 1
      fi
      tar -xzf "$tmp/$node_file" -C "$part"
    fi
    "$part/bin/node" -v >/dev/null 2>&1 || { rm -rf "$part"; echo "${say("cloud.install.node.broken", { version: "${node_version}" })}" >&2; exit 1; }
    # Another install may have put the same one there meanwhile: the first one stays.
    if [ -x "$node_dir/bin/node" ]; then rm -rf "$part"; else rm -rf "$node_dir" && mv "$part" "$node_dir"; fi
  fi
  ln -s "$node_dir" "$tmp/stillfail/node"
fi
# The Nodes no release here runs on any more, once it runs on this one (a running old one keeps its binary open): all
# of them once it runs on none (the MoonBit station's release names no NODE_VERSION).
prune_node() {
  [ -n "$node_dir" ] || { rm -rf "$cur/node"; return 0; }
  for d in "$(dirname "$node_dir")"/v*; do
    [ "$d" = "$node_dir" ] || rm -rf "$d"
  done
}

# The agents it starts are found on this PATH (Claude Code, Codex, and what they run). Each directory once: run from
# the station (whose PATH is this), it would otherwise grow with every update.
# In WSL, none of Windows' (a Windows npm's \`claude\` there would run Windows' Node).
agent_path=$(printf '%s' "$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH:/usr/bin:/bin" | tr ':' '\n' | awk -v wsl="$wsl" 'NF && !(wsl && index($0, "/mnt/") == 1) && !seen[$0]++' | paste -sd: -)
# The service's definition, as this release has it: written below, and compared with the one running now.
if use_launchd; then
  service_file="$plist"
  cat > "$tmp/service" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$label</string>
    <key>ProgramArguments</key><array><string>$(xml "$app/bin/stillfail")</string><string>start</string></array>
    <key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml "$agent_path")</string><key>STILLFAIL_DATA</key><string>$(xml "$data")</string></dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>$(xml "$data/stillfail.log")</string>
    <key>StandardErrorPath</key><string>$(xml "$data/stillfail.log")</string>
</dict>
</plist>
PLIST
elif user_systemd; then
  service_file="$unit_dir/$unit"
  # KillMode=process: stopping the service stops the station, not the jobs it runs (the next one takes them up).
  # OOMPolicy=continue: the kernel killing one process of it for memory (a job's browser, a session's tool) leaves the
  # station running; systemd's default stops the whole service then, every session and job with it.
  cat > "$tmp/service" <<UNIT
[Unit]
Description=still.fail station
After=network-online.target

[Service]
ExecStart=$app/bin/stillfail start
Environment=PATH=$agent_path
Environment=STILLFAIL_DATA=$data
Restart=always
RestartSec=5
KillMode=process
OOMPolicy=continue
StandardOutput=append:$data/stillfail.log
StandardError=append:$data/stillfail.log

[Install]
WantedBy=default.target
UNIT
else
  service_file=""
fi

# One install at a time: two at once (the station updating itself as CI's \`stillfail update\` ran, both to a release
# that could not start, 2026-11-04) each put aside the app the other had just put in, and the one whose handover failed
# put back the release that could not start. Never steal the lock while its holder PID is still alive (a legitimate
# drain can take up to 630 s); only reclaim dead holders or an abandoned lock directory with no pid after 30 s.
lock_dir="$cur/run/install.lock"
mkdir -p "$cur/run"
lock_boot_id() {
  if [ -r /proc/sys/kernel/random/boot_id ]; then
    tr -d ' \\r\\n' < /proc/sys/kernel/random/boot_id 2>/dev/null || true
  elif [ "$os" = Darwin ]; then
    sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*sec = \\([0-9]*\\).*/\\1/p' || true
  fi
}
lock_proc_sig() {
  ps -o lstart=,command= -p "$1" 2>/dev/null | tr '\\n' ' ' | sed 's/^ *//;s/ *$//' || true
}
lock_mtime() {
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || true
}
cur_boot=$(lock_boot_id)
acquire_install_lock() {
  waited=0
  until mkdir "$lock_dir" 2>/dev/null; do
    holder=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if [ -n "$holder" ]; then
      stale=""
      if ! kill -0 "$holder" 2>/dev/null; then
        stale=1
      elif [ -f "$lock_dir/meta" ]; then
        h_boot=$(sed -n '1p' "$lock_dir/meta" 2>/dev/null || true)
        h_sig=$(sed -n '2p' "$lock_dir/meta" 2>/dev/null || true)
        if [ -n "$h_boot" ] && [ -n "$cur_boot" ] && [ "$h_boot" != "$cur_boot" ]; then
          stale=1
        elif [ -n "$h_sig" ]; then
          cur_sig=$(lock_proc_sig "$holder")
          if [ -n "$cur_sig" ] && [ "$cur_sig" != "$h_sig" ]; then
            stale=1
          fi
        fi
      fi
      if [ -n "$stale" ]; then
        next_h=$(cat "$lock_dir/next_pid" 2>/dev/null || true)
        cur_h=$(cat "$lock_dir/pid" 2>/dev/null || true)
        if [ -n "$next_h" ] && [ "$next_h" != "$holder" ] && { [ -z "\${h_boot:-}" ] || [ -z "$cur_boot" ] || [ "$h_boot" = "$cur_boot" ]; } && kill -0 "$next_h" 2>/dev/null; then
          stale=""
        elif [ -n "$cur_h" ] && [ "$cur_h" != "$holder" ]; then
          stale=""
        fi
      fi
      if [ -n "$stale" ]; then
        rm -rf "$lock_dir"
        continue
      fi
      if [ "$waited" -ge 900 ]; then
        echo "${say("cloud.install.busy", { product: "\${product}", pid: "\${holder}" })}" >&2
        return 1
      fi
    else
      lmt=$(lock_mtime "$lock_dir")
      now_s=$(date +%s 2>/dev/null || true)
      if [ -n "$lmt" ] && [ -n "$now_s" ] && [ $((now_s - lmt)) -ge 30 ]; then
        rm -rf "$lock_dir"
        continue
      fi
    fi
    sleep 1
    waited=$((waited + 1))
  done
  lock_self="$1"
  printf '%s\\n%s\\n' "$cur_boot" "$(lock_proc_sig "$lock_self")" > "$lock_dir/meta.tmp" && mv "$lock_dir/meta.tmp" "$lock_dir/meta"
  printf '%s\\n' "$lock_self" > "$lock_dir/pid.tmp" && mv "$lock_dir/pid.tmp" "$lock_dir/pid"
}
acquire_install_lock "$$" || exit 1
trap 'rm -rf "$tmp"; [ "$(cat "$lock_dir/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$app.new" "$lock_dir"' EXIT

# Verify a PID actually belongs to this station's data/app directory (using kernel NUL-delimited argv on Linux
# or exact boundary matching on macOS) before sending any lifecycle signal (USR1, USR2, TERM, KILL).
is_our_station_pid() {
  sp_id="$1"
  [ -n "$sp_id" ] && kill -0 "$sp_id" 2>/dev/null || return 1
  real_data=$(cd "$data" 2>/dev/null && pwd -P || printf '%s' "$data")
  real_app=$(cd "$app" 2>/dev/null && pwd -P || printf '%s' "$real_data/app")
  if [ -r "/proc/$sp_id/cmdline" ]; then
    # Linux: /proc/<pid>/cmdline is NUL-delimited exact argv[], preserving spaces in STILLFAIL_DATA / app paths.
    tr '\\0' '\\n' < "/proc/$sp_id/cmdline" 2>/dev/null | awk -v app="$app" -v rapp="$real_app" -v data="$data" -v cur="$cur" -v rdata="$real_data" '
      function is_data(v) { return (v == data || v == cur || v == rdata) }
      function is_app(v) { return (v == app || v == data "/app" || v == rapp || v == rdata "/app") }
      { args[++n] = $0 }
      END {
        if (n < 1) exit 1
        has_our = 0
        for (i = 1; i <= n; i++) {
          if (args[i] == "--data" && i < n) {
            if (!is_data(args[i+1])) exit 1
            has_our = 1
          } else if (args[i] == "--app" && i < n) {
            if (!is_app(args[i+1])) exit 1
            has_our = 1
          } else if (index(args[i], "--data=") == 1) {
            if (!is_data(substr(args[i], 8))) exit 1
            has_our = 1
          } else if (index(args[i], "--app=") == 1) {
            if (!is_app(substr(args[i], 7))) exit 1
            has_our = 1
          }
        }
        exe = args[1]
        base = exe; sub(/^.*\\//, "", base)
        if ((base == "sh" || base == "dash" || base == "bash") && n >= 2) {
          exe = args[2]
        }
        if (exe == app "/bin/stillfail" || exe == data "/app/bin/stillfail" || exe == rapp "/bin/stillfail" || exe == rdata "/app/bin/stillfail" || exe == app "/mesh/target/release/stillfail-station" || exe == data "/app/mesh/target/release/stillfail-station" || exe == rapp "/mesh/target/release/stillfail-station" || exe == rdata "/app/mesh/target/release/stillfail-station") exit 0
        ebase = exe; sub(/^.*\\//, "", ebase)
        if (ebase == "stillfail-station" && has_our == 1) exit 0
        exit 1
      }
    '
    return $?
  fi
  cmd_s=$(ps -ww -p "$sp_id" -o command= 2>/dev/null || true)
  [ -n "$cmd_s" ] || return 1
  printf '%s\\n' "$cmd_s" | awk -v app="$app" -v rapp="$real_app" -v data="$data" -v cur="$cur" -v rdata="$real_data" '
    function starts_exact(s, pfx) {
      if (index(s, pfx) != 1) return 0
      rest = substr(s, length(pfx) + 1)
      return (rest == "" || substr(rest, 1, 1) == " ")
    }
    function has_flag_val(s, flag, val) {
      pat = " " flag " " val
      pos = index(s, pat)
      if (pos > 0) {
        after = substr(s, pos + length(pat))
        if (after == "" || substr(after, 1, 2) == " -") return 1
      }
      pat2 = " " flag "=" val
      pos2 = index(s, pat2)
      if (pos2 > 0) {
        after2 = substr(s, pos2 + length(pat2))
        if (after2 == "" || substr(after2, 1, 2) == " -") return 1
      }
      return 0
    }
    function matches_data_flag(s) {
      return (has_flag_val(s, "--data", data) || has_flag_val(s, "--data", cur) || has_flag_val(s, "--data", rdata))
    }
    function matches_app_flag(s) {
      return (has_flag_val(s, "--app", app) || has_flag_val(s, "--app", data "/app") || has_flag_val(s, "--app", rapp) || has_flag_val(s, "--app", rdata "/app"))
    }
    {
      s = $0
      if (index(s, " --data ") > 0 || index(s, " --data=") > 0) {
        if (!matches_data_flag(s)) exit 1
      }
      if (index(s, " --app ") > 0 || index(s, " --app=") > 0) {
        if (!matches_app_flag(s)) exit 1
      }
      t = s
      if (sub(/^(\\/bin\\/|\\/usr\\/bin\\/)?(sh|dash|bash) /, "", t) == 0) t = s
      if (starts_exact(t, app "/bin/stillfail") || starts_exact(t, data "/app/bin/stillfail") || starts_exact(t, rapp "/bin/stillfail") || starts_exact(t, rdata "/app/bin/stillfail") || starts_exact(t, app "/mesh/target/release/stillfail-station") || starts_exact(t, data "/app/mesh/target/release/stillfail-station") || starts_exact(t, rapp "/mesh/target/release/stillfail-station") || starts_exact(t, rdata "/app/mesh/target/release/stillfail-station")) exit 0
      has_our = (matches_data_flag(s) || matches_app_flag(s))
      if (has_our && (t ~ /(^|\\/)stillfail-station($| )/)) exit 0
      exit 1
    }
  '
}

# Read running station state AFTER acquiring install.lock so a queued installer never acts on a stale pre-lock PID.
station_json="$cur/run/station.json"
said() { sed -n "s/.*\\"$1\\": *\\([0-9]*\\).*/\\1/p" "$station_json" 2>/dev/null | head -1; }
pid=""
if [ -z "$token" ] && [ -z "$token_file" ] && [ -f "$station_json" ]; then
  pid=$(said pid)
  # Still this station (a pid is reused once its process is gone): signals go to nothing else.
  if [ -n "$pid" ] && ! is_our_station_pid "$pid"; then
    pid=""
  fi
fi
# The service's definition, less its PATH: what makes a service "changed".
without_path() { sed -e 's#<key>PATH</key><string>[^<]*</string>##' -e '/^Environment=PATH=/d' "$1"; }
# (another product's service beside it for the same data is a change too: taken away by a restart)
same_service() { [ -z "$dup_products" ] && { [ -z "$service_file" ] || { [ -f "$service_file" ] && [ "$(without_path "$tmp/service")" = "$(without_path "$service_file")" ]; }; }; }
# Whether this runs inside the station: the station among the processes it comes from (an agent's turn, a job).
inside_station() {
  p=$$
  while [ -n "$p" ] && [ "$p" -gt 1 ]; do
    [ "$p" = "$pid" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}

# Independent out-of-band rescue daemon (station/native/rescue): installed outside $app under $data/rescue/bin/current/.
# Seeds the initial binary ONLY when missing (passing --self-check) and idempotently registers its separate OS service.
# Routine daily station updates NEVER overwrite an existing $rescue_bin or restart an already-running rescue service.
ensure_rescue() {
  [ -z "\${STILLFAIL_NO_RESCUE:-}" ] || return 0
  r_src=""
  if [ -x "$tmp/stillfail/rescue/stillfail-rescue" ]; then
    r_src="$tmp/stillfail/rescue/stillfail-rescue"
  elif [ -x "$app/rescue/stillfail-rescue" ]; then
    r_src="$app/rescue/stillfail-rescue"
  fi
  if [ ! -x "$rescue_bin" ] && [ -n "$r_src" ]; then
    if "$r_src" --self-check >/dev/null 2>&1; then
      mkdir -p "$rescue_dir/bin/current"
      chmod 700 "$rescue_dir" 2>/dev/null || true
      cp "$r_src" "$rescue_bin.part" && chmod 755 "$rescue_bin.part" && mv "$rescue_bin.part" "$rescue_bin"
      if [ -f "$tmp/stillfail/BUILD" ]; then
        printf '0.1.%s\n' "$(cat "$tmp/stillfail/BUILD")" > "$rescue_dir/VERSION"
      elif [ -f "$app/BUILD" ]; then
        printf '0.1.%s\n' "$(cat "$app/BUILD")" > "$rescue_dir/VERSION"
      fi
    fi
  fi
  [ -x "$rescue_bin" ] || return 0
  if use_launchd; then
    mkdir -p "$(dirname "$rescue_plist")"
    cat > "$tmp/rescue.plist" <<RPLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$rescue_label</string>
    <key>ProgramArguments</key><array><string>$(xml "$rescue_bin")</string><string>run</string><string>--data</string><string>$(xml "$data")</string></array>
    <key>EnvironmentVariables</key><dict><key>STILLFAIL_DATA</key><string>$(xml "$data")</string></dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>StandardOutPath</key><string>$(xml "$rescue_dir/rescue.log")</string>
    <key>StandardErrorPath</key><string>$(xml "$rescue_dir/rescue.log")</string>
</dict>
</plist>
RPLIST
    if [ ! -f "$rescue_plist" ] || ! cmp -s "$tmp/rescue.plist" "$rescue_plist"; then
      cp "$tmp/rescue.plist" "$rescue_plist"
      launchctl bootout "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$rescue_label" >/dev/null 2>&1 || break; sleep 1; done
      launchctl enable "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$rescue_plist" 2>/dev/null || true
    elif ! launchctl print "gui/$(id -u)/$rescue_label" >/dev/null 2>&1; then
      launchctl enable "gui/$(id -u)/$rescue_label" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$rescue_plist" 2>/dev/null || true
    fi
  elif user_systemd; then
    mkdir -p "$unit_dir"
    cat > "$tmp/rescue.service" <<RUNIT
[Unit]
Description=still.fail rescue daemon
After=network-online.target

[Service]
ExecStart="$rescue_bin" run --data "$data"
Environment="STILLFAIL_DATA=$data"
Environment="MALLOC_ARENA_MAX=2"
Restart=always
RestartPreventExitStatus=0
RestartSec=3
KillMode=process
OOMScoreAdjust=-500
StandardOutput=append:$rescue_dir/rescue.log
StandardError=append:$rescue_dir/rescue.log

[Install]
WantedBy=default.target
RUNIT
    if [ ! -f "$unit_dir/$rescue_unit" ] || ! cmp -s "$tmp/rescue.service" "$unit_dir/$rescue_unit"; then
      cp "$tmp/rescue.service" "$unit_dir/$rescue_unit"
      systemctl --user daemon-reload 2>/dev/null || true
      systemctl --user enable "$rescue_unit" >/dev/null 2>&1 || true
      systemctl --user restart "$rescue_unit" 2>/dev/null || true
    else
      systemctl --user is-active --quiet "$rescue_unit" 2>/dev/null || systemctl --user start "$rescue_unit" 2>/dev/null || true
    fi
  elif [ -n "\${STILLFAIL_CONTAINER:-}" ]; then
    :
  else
    r_alive=""
    if command -v flock >/dev/null 2>&1 && [ -f "$rescue_dir/rescue.lock" ]; then
      flock -n "$rescue_dir/rescue.lock" true 2>/dev/null || r_alive=yes
    elif [ -f "$rescue_dir/rescue.pid" ]; then
      r_pid=$(cat "$rescue_dir/rescue.pid" 2>/dev/null || true)
      case "$(ps -p "\${r_pid:-0}" -o command= 2>/dev/null)" in
        *stillfail-rescue*) r_alive=yes ;;
      esac
    fi
    if [ -z "$r_alive" ]; then
      nohup env MALLOC_ARENA_MAX=2 STILLFAIL_DATA="$data" "$rescue_bin" run --data "$data" >> "$rescue_dir/rescue.log" 2>&1 &
      echo $! > "$rescue_dir/rescue.pid"
    fi
  fi
}

# Already on this release, and running as its service would: nothing to do (unless locally replaced).
if [ -n "$pid" ] && [ ! -f "$app/OVERRIDE" ] && [ -f "$app/VERSION" ] && cmp -s "$tmp/stillfail/VERSION" "$app/VERSION" && same_service; then
  ensure_rescue
  cp "$tmp/stillfail/CHANNEL" "$app/CHANNEL" 2>/dev/null || true
  echo "${say("cloud.install.upToDate", { version: '$(cut -c1-7 "$app/VERSION")' })}"
  exit 0
fi

# Back up the existing service definition BEFORE any \`swap_app\` (including a handoff attempt that may later
# fall back to non-handoff restart), so an unreadable plist/unit fails closed while the previous station is untouched.
had_prev_service=""
had_prev_nohup=""
if use_launchd && [ -f "$plist" ]; then
  if ! cp "$plist" "$tmp/service.old"; then
    echo "${say("cloud.install.backupFailed", { product: "\${product}", file: "\${plist}" })}" >&2
    exit 1
  fi
  had_prev_service=yes
elif user_systemd && [ -f "$unit_dir/$unit" ]; then
  if ! cp "$unit_dir/$unit" "$tmp/service.old"; then
    echo "${say("cloud.install.backupFailed", { product: "\${product}", file: "\${unit_dir}/\${unit}" })}" >&2
    exit 1
  fi
  had_prev_service=yes
elif [ -z "\${STILLFAIL_CONTAINER:-}" ] && { [ -f "$cur/stillfail.pid" ] || [ -n "$pid" ]; }; then
  had_prev_nohup=yes
fi

swapped=""
# Atomically exchange two directories on the same filesystem so $app is never absent between renames
# (macOS renamex_np RENAME_SWAP=0x2, Linux renameat2 AT_FDCWD=-100 RENAME_EXCHANGE=0x2, or GNU mv --exchange).
exchange_dirs() {
  if command -v python3 >/dev/null 2>&1 && python3 -c '
import ctypes, os, sys
try:
    libc = ctypes.CDLL(None)
    a, b = os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2])
    if sys.platform == "darwin":
        fn = libc.renamex_np
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(a, b, 2)
    elif sys.platform.startswith("linux"):
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(-100, a, -100, b, 2)
    else:
        rc = -1
    sys.exit(0 if rc == 0 else 1)
except Exception:
    sys.exit(1)
' "$1" "$2" 2>/dev/null; then
    return 0
  fi
  mv --exchange "$1" "$2" 2>/dev/null
}

swap_app() {
  mkdir -p "$data"
  rm -rf "$app.old" "$app.new"
  # Stage on $data's filesystem before moving $app aside: when $tmp is on another mount (e.g.
  # tmpfs /tmp vs btrfs /data), mv falls back to a multi-second recursive copy; staging into
  # $app.new first keeps $app live until the same-filesystem swap completes.
  if ! mv "$tmp/stillfail" "$app.new"; then
    rm -rf "$app.new"
    return 1
  fi
  if [ -d "$app" ]; then
    if exchange_dirs "$app.new" "$app"; then
      if ! mv "$app.new" "$app.old"; then
        if exchange_dirs "$app.new" "$app"; then
          rm -rf "$app.new"
        fi
        return 1
      fi
      swapped=yes
      return 0
    fi
    if ! mv "$app" "$app.old"; then
      rm -rf "$app.new"
      return 1
    fi
  fi
  if ! mv "$app.new" "$app"; then
    [ -d "$app.old" ] && [ ! -e "$app" ] && mv "$app.old" "$app"
    rm -rf "$app.new"
    return 1
  fi
  swapped=yes
}

# Handed over without stopping: the new release goes where the old one was, and the running station execs it. Only a
# launcher that becomes the release's own as it hands over (\`renew\`, station/native/launcher/src/run.rs) is handed
# over to: one from before would run on, never changed, until the machine's next start; it is restarted once instead.
handed=""
if [ -n "$pid" ] && [ -n "$(said handoff)" ] && [ -n "$(said renew)" ] && same_service; then
  started=$(said startedAt)
  swap_app
  rm -f "$data/run/handoff-failed"
  step handoff
  echo "${say("cloud.install.handoff.start")}"
  is_our_station_pid "$pid" && kill -USR2 "$pid" || true
  # The new one's 60 s to be ready and 90 s to take over (launcher/src/lifecycle.rs Times), and some.
  for _ in $(seq 1 180); do
    sleep 1
    cur_started=$(said startedAt)
    cur_pid=$(said pid)
    if [ -n "$cur_started" ] && [ "$cur_started" != "$started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
      [ "$cur_pid" = "$pid" ] && handed=yes
      break
    fi
    [ -f "$data/run/handoff-failed" ] && break
  done
  cur_started=$(said startedAt)
  cur_pid=$(said pid)
  if [ -n "$handed" ]; then
    rm -rf "$app.old" "$data/app.before-replace"
    prune_node
  elif [ -f "$data/run/handoff-failed" ] && kill -0 "$pid" 2>/dev/null && [ "$cur_started" = "$started" ]; then
    # The new release did not come up or take over, and the station is the launcher it was: the release before goes
    # back, for the Node serving on it (one that did not get ready) or the one the launcher starts after a while (one
    # that did not take over, its old one gone; Times::rollback).
    rm -rf "$app.failed"
    if [ -d "$app" ] && [ -d "$app.old" ] && exchange_dirs "$app.old" "$app"; then
      rm -rf "$app.old"
    else
      mv "$app" "$app.failed" && { mv "$app.old" "$app" || mv "$app.failed" "$app"; }
      rm -rf "$app.failed"
    fi
    echo "${say("cloud.install.handoff.keptOld", { why: '$(cat "$data/run/handoff-failed")' })}" >&2
    exit 1
  elif [ -f "$data/run/handoff-failed" ]; then
    echo "${say("cloud.install.handoff.failed", { why: '$(cat "$data/run/handoff-failed")' })}" >&2
  elif [ -n "$cur_started" ] && [ "$cur_started" != "$started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
    # It went down mid-way and its service started the new release with a verified live PID: done, the usual way.
    handed=restarted
    rm -rf "$app.old" "$data/app.before-replace"
  else
    echo "${say("cloud.install.handoff.noAnswer")}" >&2
  fi
fi

# Stopped and started again (when not handed over), and said how it went.
restart_and_finish() {
prev_started=$(said startedAt)
new_pid=""
service_written=""
stopped_prev=""
stop_pid() {
  sp="$1"
  sp_wait="\${2:-15}"
  [ -n "$sp" ] && kill -0 "$sp" 2>/dev/null || return 0
  is_our_station_pid "$sp" || return 0
  kill "$sp" 2>/dev/null || true
  for _ in $(seq 1 "$sp_wait"); do kill -0 "$sp" 2>/dev/null || return 0; sleep 1; done
  is_our_station_pid "$sp" || return 0
  kill -9 "$sp" 2>/dev/null || true
  for _ in 1 2 3; do kill -0 "$sp" 2>/dev/null || return 0; sleep 1; done
}
rollback_restart() {
  rb_why="$1"
  if [ -d "$app.old" ] || [ -n "$stopped_prev" ]; then
    if [ -d "$app.old" ]; then
      if use_launchd; then
        launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
        for _ in 1 2 3 4 5; do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 1; done
      elif user_systemd; then
        systemctl --user stop "$unit" 2>/dev/null || true
      fi
      [ -n "\${new_pid:-}" ] && stop_pid "$new_pid"
      rm -rf "$app.failed"
      rb_restored=""
      if [ -d "$app" ] && exchange_dirs "$app.old" "$app"; then
        rm -rf "$app.old"
        rb_restored=yes
      elif mv "$app" "$app.failed"; then
        if mv "$app.old" "$app"; then
          rm -rf "$app.failed"
          rb_restored=yes
        else
          mv "$app.failed" "$app" 2>/dev/null || true
        fi
      fi
      if [ -z "$rb_restored" ]; then
        echo "${say("cloud.install.rollback.kept", { product: "\${product}", why: "\${rb_why}", path: "\${app}.old" })}" >&2
        exit 1
      fi
      [ -e "$app/bin/stillfail" ] && ln -sf "$app/bin/stillfail" "$HOME/.local/bin/$product" 2>/dev/null || true
    fi
    rb_start_ok=yes
    if use_launchd; then
      if [ -n "$had_prev_service" ] && [ -f "$tmp/service.old" ]; then
        cp "$tmp/service.old" "$plist" || rb_start_ok=""
        launchctl enable "gui/$(id -u)/$label" 2>/dev/null || true
        rb_boot=""
        for _ in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && { rb_boot=yes; break; }; sleep 1; done
        [ -n "$rb_boot" ] || rb_start_ok=""
      else
        [ -n "$service_written" ] && rm -f "$plist" 2>/dev/null || true
        if [ -n "$had_prev_nohup" ]; then
          if [ -x "$app/bin/stillfail" ]; then
            nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
            rb_pid=$!
            echo "$rb_pid" > "$data/stillfail.pid"
            sleep 0.2 2>/dev/null || sleep 1
            kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
          else
            rb_start_ok=""
          fi
        fi
      fi
    elif user_systemd; then
      if [ -n "$had_prev_service" ] && [ -f "$tmp/service.old" ]; then
        cp "$tmp/service.old" "$unit_dir/$unit" || rb_start_ok=""
        systemctl --user daemon-reload 2>/dev/null || rb_start_ok=""
        systemctl --user restart "$unit" 2>/dev/null || rb_start_ok=""
      else
        if [ -n "$service_written" ]; then
          systemctl --user disable --now "$unit" 2>/dev/null || true
          rm -f "$unit_dir/$unit" 2>/dev/null || true
          systemctl --user daemon-reload 2>/dev/null || true
        fi
        if [ -n "$had_prev_nohup" ]; then
          if [ -x "$app/bin/stillfail" ]; then
            nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
            rb_pid=$!
            echo "$rb_pid" > "$data/stillfail.pid"
            sleep 0.2 2>/dev/null || sleep 1
            kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
          else
            rb_start_ok=""
          fi
        fi
      fi
    elif [ -z "\${STILLFAIL_CONTAINER:-}" ]; then
      if [ -x "$app/bin/stillfail" ]; then
        nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
        rb_pid=$!
        echo "$rb_pid" > "$data/stillfail.pid"
        sleep 0.2 2>/dev/null || sleep 1
        kill -0 "$rb_pid" 2>/dev/null || rb_start_ok=""
      else
        rb_start_ok=""
      fi
    fi
    if [ -n "$rb_start_ok" ]; then
      echo "${say("cloud.install.restart.rolledBack", { why: "\${rb_why}" })}" >&2
    else
      echo "${say("cloud.install.rollback.restartFailed", { product: "\${product}", why: "\${rb_why}", path: "\${app}" })}" >&2
    fi
  else
    echo "${say("cloud.install.failed", { product: "\${product}", why: "\${rb_why}" })}" >&2
  fi
  exit 1
}

if [ -z "$handed" ] && [ -n "$pid" ] && [ -n "$(said drain)" ] && [ -z "\${STILLFAIL_NO_DRAIN:-}" ] && is_our_station_pid "$pid"; then
  # Restarted: once no turn runs, so none is cut off (at most 10 minutes; it takes no new ones meanwhile).
  rm -f "$cur/run/drained"
  step drain
  kill -USR1 "$pid" 2>/dev/null || true
  echo "${say("cloud.install.drain")}"
  for _ in $(seq 1 630); do
    { [ -f "$cur/run/drained" ] || ! kill -0 "$pid" 2>/dev/null; } && break
    sleep 1
  done
fi

if [ -z "$handed" ]; then
step restart
# One running at a time: the old one stops and releases run/station.lock before the new one takes its place.
if [ -n "$had_prev_service" ] || [ -n "$had_prev_nohup" ] || [ -n "$pid" ]; then
  stopped_prev=yes
fi
if use_launchd; then
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  # bootout returns before the service is gone; bootstrapping it again before then fails.
  for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break; sleep 1; done
  if [ -f "$cur/stillfail.pid" ]; then
    stop_pid "$(cat "$cur/stillfail.pid" 2>/dev/null || true)"
    rm -f "$cur/stillfail.pid"
  fi
  if [ -n "$pid" ]; then
    if [ -n "\${STILLFAIL_CONTAINER:-}" ]; then stop_pid "$pid" 30; else stop_pid "$pid"; fi
  fi
else
  if user_systemd; then
    systemctl --user stop "$unit" 2>/dev/null || true
  fi
  if [ -f "$cur/stillfail.pid" ]; then
    stop_pid "$(cat "$cur/stillfail.pid" 2>/dev/null || true)"
    rm -f "$cur/stillfail.pid"
  fi
  if [ -n "$pid" ]; then
    if [ -n "\${STILLFAIL_CONTAINER:-}" ]; then stop_pid "$pid" 30; else stop_pid "$pid"; fi
  fi
fi
# Another product's service for this same data, and its command linked to this release: taken away for good.
for dp_pair in $dup_products; do
  dp=\${dp_pair%%:*} dr=\${dp_pair#*:}
  if use_launchd; then
    launchctl bootout "gui/$(id -u)/$dr.station" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$dr.station" >/dev/null 2>&1 || break; sleep 1; done
    launchctl enable "gui/$(id -u)/$dr.station" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/$dr.station.plist"
  else
    systemctl --user disable --now "$dp-station.service" 2>/dev/null || true
    rm -f "$unit_dir/$dp-station.service"
  fi
  if [ -L "$HOME/.local/bin/$dp" ]; then case "$(readlink "$HOME/.local/bin/$dp")" in "$data/app/"*) rm -f "$HOME/.local/bin/$dp" ;; esac; fi
done
if [ -z "$swapped" ]; then
  swap_app || rollback_restart "failed to stage new release"
fi
fi
mkdir -p "$HOME/.local/bin" || rollback_restart "failed to create bin directory"
ln -sf "$app/bin/stillfail" "$HOME/.local/bin/$product" || rollback_restart "failed to link command"
# Installed again after stillfail uninstall (or the app's 卸载本机 Station): no longer said so.
rm -f "$data/uninstalled"

if [ -n "$token" ] || [ -n "$token_file" ]; then
  echo "${say("cloud.install.join")}"
  # (its data named: called as \`stillfail\`, the command takes ~/.stillfail, not another product's ~/.monoid)
  if [ -n "$token_file" ]; then
    set -- --token-file "$token_file"
  else
    set -- "$token"
  fi
  if ! STILLFAIL_DATA="$data" "$app/bin/stillfail" station enroll "$origin" "$@" --stay \${lock:+--lock "$lock"} \${rig:+--rig "\${rig#rig:}"}; then
    rollback_restart "enroll failed"
  fi
fi

# Wait for the new launcher+station to publish a fresh \`startedAt\` receipt (written only after Node/station takes over)
# with a live PID. Returns 0 on verified takeover, 1 on premature crash/timeout.
wait_station_ready() {
  ws_mode="$1"
  ws_wait="\${STILLFAIL_START_WAIT:-150}"
  [ "$ws_wait" = "0" ] && return 0
  for _ in $(seq 1 "$ws_wait"); do
    cur_started=$(said startedAt)
    cur_pid=$(said pid)
    if [ -n "$cur_started" ] && [ "$cur_started" != "$prev_started" ] && [ -n "$cur_pid" ] && kill -0 "$cur_pid" 2>/dev/null; then
      return 0
    fi
    case "$ws_mode" in
      launchd)
        lp=$(launchctl print "gui/$(id -u)/$label" 2>/dev/null || true)
        case "$lp" in
          *"last exit code = (never exited)"*) ;;
          *"last exit code = 0"*) ;;
          *"last exit code = "*) return 1 ;;
        esac
        ;;
      systemd)
        unit_state=$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || true)
        if [ "$unit_state" = failed ] || [ "$unit_state" = inactive ]; then
          return 1
        fi
        ;;
      nohup)
        if [ -n "\${new_pid:-}" ] && ! kill -0 "$new_pid" 2>/dev/null; then
          return 1
        fi
        ;;
    esac
    sleep 1
  done
  return 1
}

if [ -n "$handed" ]; then
  ensure_rescue
elif use_launchd; then
  mkdir -p "$(dirname "$plist")" || rollback_restart "failed to create LaunchAgents directory"
  if ! cp "$tmp/service" "$plist"; then
    rollback_restart "failed to write LaunchAgent plist"
  fi
  service_written=yes
  started=""
  # (stopped from the app, the service is disabled: enabled, or bootstrap would load it and never start it)
  launchctl enable "gui/$(id -u)/$label" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null && { started=yes; break; }
    sleep 2
  done
  if [ -z "$started" ]; then
    echo "${say("cloud.install.launchdFailed", { command: "launchctl bootstrap gui/$(id -u) ${plist}" })}" >&2
    rollback_restart "launchctl bootstrap"
  fi
  if [ -d "$app.old" ]; then
    if ! wait_station_ready launchd; then
      rollback_restart "launchd station did not become ready"
    fi
  fi
else
  if user_systemd; then
    mkdir -p "$unit_dir" || rollback_restart "failed to create systemd user directory"
    if ! cp "$tmp/service" "$unit_dir/$unit"; then
      rollback_restart "failed to write systemd unit"
    fi
    service_written=yes
    if ! { systemctl --user daemon-reload && systemctl --user enable "$unit" >/dev/null 2>&1 && systemctl --user restart "$unit"; }; then
      rollback_restart "systemctl restart"
    fi
    if [ -d "$app.old" ]; then
      if ! wait_station_ready systemd; then
        unit_state=$(systemctl --user show -p ActiveState --value "$unit" 2>/dev/null || true)
        rollback_restart "systemd station did not become ready (\${unit_state:-unknown})"
      fi
    fi
    # Also with no one logged in (a server): the user's services start with the machine.
    loginctl enable-linger "$(id -un)" 2>/dev/null || lingering="no"
  elif [ -n "\${STILLFAIL_CONTAINER:-}" ]; then
    # (the container's entrypoint starts it once install.lock is released; container trial rollback is out of scope here)
    in_container="yes"
  else
    nohup env PATH="$agent_path" STILLFAIL_DATA="$data" "$app/bin/stillfail" start >> "$data/stillfail.log" 2>&1 &
    new_pid=$!
    echo "$new_pid" > "$data/stillfail.pid"
    if [ -d "$app.old" ]; then
      if ! wait_station_ready nohup; then
        rollback_restart "station failed to start"
      fi
    fi
    no_service="yes"
  fi
fi
if [ -z "$handed" ]; then
  rm -rf "$app.old" "$data/app.before-replace"
  prune_node
fi
[ -n "$handed" ] || ensure_rescue

echo
if [ "$handed" = yes ]; then
  echo "${say("cloud.install.updated")}"
else
  echo "${say("cloud.install.installed")}"
fi
echo "  ${say("cloud.install.where.app", { app: "${app}" })}"
# Joining from a shell whose PATH lacks ~/.local/bin (a fresh Linux user, a macOS one before any tool put it there):
# the command just linked would be "not found". Said how to run it now and how to have it in new terminals.
if [ -n "$token" ] || [ -n "$token_file" ]; then
  case ":$PATH:" in
    *":$HOME/.local/bin:"*|*":$HOME/.local/bin/:"*) ;;
    *)
      case "\${SHELL:-}" in */zsh) rc='~/.zshrc' ;; */bash) if [ "$os" = Darwin ]; then rc='~/.bash_profile'; else rc='~/.bashrc'; fi ;; *) rc='~/.profile' ;; esac
      echo "  ${say("cloud.install.where.path", { command: "\${product}", dir: "\${HOME}/.local/bin", rc: "\${rc}" })}"
      echo "    echo 'export PATH=\\"\\$HOME/.local/bin:\\$PATH\\"' >> \${rc}"
      ;;
  esac
fi
echo "  ${say("cloud.install.where.data", { data: "$data" })}"
echo "  ${say("cloud.install.where.status")}"
[ "$os" = Linux ] && [ -z "\${no_service:-}" ] && [ -z "\${in_container:-}" ] && echo "  ${say("cloud.install.where.service", { unit: "$unit" })}"
[ -n "\${lingering:-}" ] && echo "  ${say("cloud.install.where.linger", { user: "$(id -un)" })}"
if [ -n "\${in_container:-}" ]; then
  echo "  ${say("cloud.install.where.container")}"
elif [ -n "$wsl" ] && [ -n "\${no_service:-}" ]; then
  echo "  ${say("cloud.install.where.wslSystemd")}"
elif [ -n "\${no_service:-}" ]; then
  echo "  ${say("cloud.install.where.noService")}"
elif [ -n "$wsl" ]; then
  # Said when it is set up, or could not be on a machine joining a workspace (an update leaves it as it was).
  if keep_wsl; then echo "  ${say("cloud.install.where.wslKept", { distro: "\${WSL_DISTRO_NAME}" })}"
  elif [ -n "$token" ]; then echo "  ${say("cloud.install.where.wslKeep", { distro: "\${WSL_DISTRO_NAME:-<distro>}" })}"; fi
fi
# The agents as the station will find them (its PATH).
missing=""
(PATH="$agent_path"; command -v claude) >/dev/null 2>&1 || missing="$missing Claude Code"
(PATH="$agent_path"; command -v codex) >/dev/null 2>&1 || missing="$missing Codex"
if [ -n "$missing" ]; then
  echo
  echo "${say("cloud.install.agents.missing", { missing: "${missing}" })}"
  echo "  ${say("cloud.install.agents.claude")}"
  echo "  ${say("cloud.install.agents.codex")}"
  echo "${say("cloud.install.agents.signIn")}"
fi
}

if [ -z "$handed" ] && [ -n "$pid" ] && inside_station; then
  # Apart from the caller (a process group of its own, output to a file): it restarts once the caller's turn is over.
  mkdir -p "$cur/run"
  echo "${say("cloud.install.inside")}"
  echo "  ${say("cloud.install.insideLog", { log: "$data/run/update.log" })}"
  trap - EXIT
  set -m
  # (the lock held on by what goes on: publish next_pid while parent is still alive so a concurrent reaper
  # observing parent exit sees next_pid alive and never deletes the handed-off lock)
  ( trap '' HUP
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -f "$lock_dir/bg" ] && break; sleep 0.1 2>/dev/null || sleep 1; done
    my_lock_pid=$(cat "$lock_dir/pid" 2>/dev/null || true)
    trap 'rm -rf "$tmp"; [ -n "\${my_lock_pid:-}" ] && [ "$(cat "$lock_dir/pid" 2>/dev/null || true)" = "$my_lock_pid" ] && rm -rf "$app.new" "$lock_dir"' EXIT
    restart_and_finish
  ) > "$cur/run/update.log" 2>&1 < /dev/null &
  bg_pid=$!
  printf '%s\\n' "$bg_pid" > "$lock_dir/next_pid.tmp" && mv "$lock_dir/next_pid.tmp" "$lock_dir/next_pid"
  rm -f "$lock_dir/meta"
  printf '%s\\n' "$bg_pid" > "$lock_dir/pid.tmp" && mv "$lock_dir/pid.tmp" "$lock_dir/pid"
  printf '%s\\n%s\\n' "$cur_boot" "$(lock_proc_sig "$bg_pid")" > "$lock_dir/meta.tmp" && mv "$lock_dir/meta.tmp" "$lock_dir/meta"
  rm -f "$lock_dir/next_pid"
  : > "$lock_dir/bg"
  exit 0
fi
restart_and_finish
`;
