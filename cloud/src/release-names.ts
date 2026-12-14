// The releases bucket's names that never change, apart from the Worker's code so that scripts and their tests read them
// too (scripts/release-put.sh writes these once: test/release-write-once.test.ts holds its copy equal).

import { TUI_ARCHIVE } from "./install-tui.ts";

/** A file named by its version (a build's zip or installer and its blockmap, raw form and deltas, an apk and its deltas, a Linux build's deltas, a Node, a module's package, a face's, the site's film) or by its content (the station's archives kept under their own names, their deltas, prebuilt natives) never changes; the rest do (the feeds, the station's). */
export const VERSIONED = /^(fonts|natives)\/|-[0-9.]+-(arm64-mac\.zip|(x64|arm64)-win\.exe)(\.blockmap|\.raw\.zst|\.from-[0-9]+\.delta)?$|^desktop\/web\/stillfail-beta-web-[0-9.]+\.tar\.gz$|-[0-9]+\.apk(\.from-[0-9]+\.delta)?$|^linux\/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz\.from-[0-9]+\.delta$|^station\/archive\/(stable|beta)\/[0-9]+-[0-9a-f]{64}-|^node\/node-v[0-9.]+-[a-z0-9-]+\.(tar\.gz|zip)(\.sha256)?$|^modules\/[a-z][a-z0-9]*\/[a-z][a-z0-9]*-0\.1\.[0-9]+(-[a-z0-9-]+)?\.tar\.gz$|^site\/film-[a-z]+-[0-9]+\.mp4$/;

/** Whether `file` is immutable (content- or version-addressed) and safe to cache at Cloudflare's edge. */
export const isImmutableRelease = (file: string): boolean => VERSIONED.test(file) || TUI_ARCHIVE.test(file);
