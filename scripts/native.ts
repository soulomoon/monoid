// The native parts the TypeScript station and clients use, prebuilt: each one
// is named by a key, the hash of all that goes into it (its sources, as git has them, not its tests, and every vendored
// crate it uses; its Cargo.lock; the Rust toolchain; the target; how it is built), and found, in this order, in
//   1. the cache on this machine, which every worktree shares: ~/Library/Caches/stillfail-native (macOS),
//      $XDG_CACHE_HOME/stillfail-native or ~/.cache/stillfail-native (Linux), %LOCALAPPDATA%\stillfail-native (Windows),
//      or $STILLFAIL_NATIVE_CACHE;
//   2. $STILLFAIL_NATIVE_INBOX, a directory of artifacts (CI: those a branch's natives job built, as a run artifact);
//   3. the release `native-artifacts` of AFK-surf/monoid on GitHub (public: plain HTTPS, no login), which CI
//      publishes to from main;
//   4. built here, from the checkout (and said so).
// So an everyday build or test compiles no Rust; only a change to a part's own sources builds it, once per machine.
//
//   node scripts/native.ts path <part> [target]        where it is (a directory), getting or building it first
//   node scripts/native.ts file <part> [target]        its main file (mesh.node, stillfail-runner, …)
//   node scripts/native.ts file-key <part> <target> <key>  a prebuilt part by its already computed key (never builds)
//   node scripts/native.ts key <part> [target]         its key
//   node scripts/native.ts fetch <part> [target]       into the cache, never building (fails when not prebuilt)
//   node scripts/native.ts build <part> [target]       built here, into the cache, whatever is there
//   node scripts/native.ts trim                        the cache within STILLFAIL_NATIVE_CACHE_MAX_BYTES (unset: 10 GiB)
//   node scripts/native.ts run <part>… -- <command…>   the command, with each part's variable set (STILLFAIL_MESH_NATIVE, …)
//   node scripts/native.ts iroh-pkg [dir]              the web's iroh (iroh-wasm) put in web/src/core/iroh-pkg
//   node scripts/native.ts status                      every part and target: key, and whether cached / published
//   node scripts/native.ts missing [--windows] [--mac] [--linux] [part[:target]…]    those (default: all of ours) the release
//        and the store lack, one a line: every flag's and every part named, each once
//   node scripts/native.ts parts [--windows|--mac|--linux]      what missing and ensure take by default, one a line
//   node scripts/native.ts missing --prebuilt          the prebuilt ones (`msvc`: the shell and engine, Android's,
//        Windows' and Linux', which the mbui app's jobs only fetch; `prebuilt`: ghostty-vt) in neither the store nor
//        the release, one a line
//   node scripts/native.ts ensure [--windows] [--publish | --publish-store] [--outbox DIR] [part[:target]…]
//        CI: each (default: all) in the cache, built when not prebuilt; --publish uploads what the release and the
//        store lack (gh, main only), then prunes those parts and targets to the newest 10 (sweeping all groups past 800); --publish-store puts what the
//        store lacks in the store instead (release-put.sh, CLOUDFLARE_API_TOKEN), never asking GitHub (the Shanghai
//        Macs' main jobs: their `gh release upload` timed out at the job's 5 minutes again and again, 2026-11-25);
//        --outbox copies the artifacts the release lacks there (a branch's run artifact)
//        The default leaves out what only Windows builds (MSVC's: the mbui app's shell and engine); --windows is those.
//        Never what only Linux builds (the mbui app's Linux shell and engine: the prebuild workflow's alone), nor
//        what is built only by hand (`prebuilt`: ghostty-vt, prebuild --release on a Mac).
//   node scripts/native.ts prune [N]                   the release keeps the newest N (10) of each part and target
//   node scripts/native.ts prebuild [--release] [part:target…]   each (default: the Windows parts) in neither the store
//        (STORE: the releases bucket's natives/) nor the release, got or built here (Windows builds the Windows ones, a
//        Mac cross-builds them), then put in the store (scripts/release-put.sh: CLOUDFLARE_API_TOKEN, the releases
//        bucket's), for CI to fetch. CI builds those (`msvc`) only when asked, in the prebuild workflow
//        (.github/workflows/prebuild.yml, run by hand); its other jobs fetch them, or fail saying to run it.
//        --release: in the release native-artifacts instead (gh), which native.ts fetches from after the store (the
//        workflow's, and a machine's without the bucket's token).
//   node scripts/native.ts store-sync                  CI on main: each prebuilt part at its key that the release has and
//        the store lacks, copied there (release-put.sh, CLOUDFLARE_API_TOKEN); never built. (Every part, not only the
//        Windows ones: the release's download answered GitHub's runners 504 again and again on 2026-11-08, iroh-wasm's,
//        failing every branch's bundle, static and check-linux; the store is asked first. And the readers: the release
//        keeps 10 of a part, a few hours of main's, so a stable release of the day before found its readers gone and
//        built all four in its station job, past its 10 minutes. scripts/release-prune.ts deletes a reader there after
//        14 days. Not pion-harness, the tests' alone.)
//
// STILLFAIL_NATIVE=build never downloads (builds what the cache lacks); STILLFAIL_NATIVE=offline neither downloads nor
// builds. Builds go to $CARGO_TARGET_DIR/native/<part> when it is set (station crates add the target to the part),
// else the crate's own target/ (a worktree's own:
// a vendored crate built from two checkouts in one target confuses rustc, docs/operations.md).
import { execFileSync, spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir, hostname, platform as osPlatform, arch as osArch, tmpdir } from "node:os";
import { request as httpsRequest } from "node:https";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/// The Rust every part is built with (rustup installs it on first use): part of each key, so a newer one is a rebuild.
const TOOLCHAIN = "1.95.0";
/// The NDK and the lowest Android API the app supports.
const NDK = "28.2.13676358";
const ANDROID_API = 29;
/// zig, for the Linux builds from a Mac (cargo-zigbuild): only its own version builds what gets published.
const ZIG = "0.16.0";
const REPO = process.env.STILLFAIL_NATIVE_REPO ?? "AFK-surf/monoid";
const RELEASE = process.env.STILLFAIL_NATIVE_RELEASE ?? "native-artifacts";
/// The store of the parts prebuilt on a development machine (`prebuild`): the releases bucket's natives/, served by
/// still.fail cloud (install.ts releaseType) to anyone, as the release is by GitHub.
const STORE = process.env.STILLFAIL_NATIVE_STORE ?? "https://app.monoid.build/releases/natives";
/// GitHub and its API, where the release is (others only for scripts/native-download-test.mjs's server of its own).
const GITHUB = process.env.STILLFAIL_NATIVE_GITHUB ?? "https://github.com";
const GITHUB_API = process.env.STILLFAIL_NATIVE_GITHUB_API ?? "https://api.github.com";

/// the CI Mac's CI may resolve the release store directly, just as release-put.sh does for Cloudflare's API. Keep the
/// original Host and TLS name, and leave GitHub and any other store or redirect to the machine's usual routing.
export async function fetchNative(at: string, init: RequestInit = {}, redirects = 0): Promise<Response> {
  const url = new URL(at), dns = process.env.STILLFAIL_DIRECT_DNS;
  if (!dns || url.protocol !== "https:" || (url.hostname !== "app.monoid.build" && url.hostname !== "app.still.fail") || (init.method && init.method !== "GET")) return fetch(at, init);
  if (redirects > 20) throw new Error("too many native store redirects");
  try {
    const resolver = new Resolver();
    resolver.setServers([dns]);
    const abort = () => resolver.cancel();
    init.signal?.addEventListener("abort", abort, { once: true });
    let addresses: string[];
    try {
      init.signal?.throwIfAborted();
      addresses = await resolver.resolve4(url.hostname);
    } finally { init.signal?.removeEventListener("abort", abort); }
    const address = addresses[0];
    if (!address) throw new Error("no IPv4 address for the native store");
    const headers = Object.fromEntries(new Headers(init.headers));
    headers.host = url.host;
    const response = await new Promise<import("node:http").IncomingMessage>((ok, fail) => {
      const request = httpsRequest({ hostname: address, port: url.port || 443, servername: url.hostname,
        path: `${url.pathname}${url.search}`, method: "GET", headers, signal: init.signal ?? undefined }, ok);
      request.on("error", fail);
      request.end();
    });
    const status = response.statusCode ?? 0, location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location && init.redirect !== "manual") {
      response.resume();
      if (init.redirect === "error") throw new Error("native store redirected");
      return fetchNative(new URL(location, url).toString(), init, redirects + 1);
    }
    const resultHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) for (const item of value) resultHeaders.append(name, item);
      else if (value !== undefined) resultHeaders.set(name, value);
    }
    const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
    if (!body) response.resume();
    return new Response(body, { status, headers: resultHeaders });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    log(`direct native store connection failed (${(error as Error).message}); using the usual route`);
    return fetch(at, init);
  }
}
/// still.fail Helper's icon (design/brand/make.py draws it): in its own directory, one of its inputs.
const HELPER_ICON = "station/native/helper/icon.png";
const VENDORED = ["vendor/iroh", "vendor/iroh-mdns-address-lookup", "vendor/n0-mainline", "vendor/netwatch", "vendor/noq-udp", "vendor/swarm-discovery"];
/// The Hermes of the core's engine: React Native's `rn` (on Android its hermes-android, libhermes.so and its headers, as
/// pion/app/scripts/android-core.sh packs it), and on Windows, which has no prebuilt one with its C++ API,
/// facebook/hermes at the tag that Hermes is made from.
const HERMES = { rn: "0.81.4", tag: "hermes-2025-07-07-RNv0.81.0-e0fc67142ec0763c6b6153ca2bf96df815539782" };
/// How Hermes and the engine are built on Linux: clang, CMake and Ninja, a release with no debugger, position
/// independent (linked into the engine's shared library), ICU the build machine's shared libraries (Ubuntu's: its
/// static ones are not position independent on x86-64, and a shared library cannot take them), carried beside the
/// engine and hermesc (ICU_LINUX), which find them there ($ORIGIN): the same ICU on every distribution whatever it has,
/// as Windows' takes the system's.
const HERMES_LINUX_CMAKE = ["-G", "Ninja", "-DCMAKE_C_COMPILER=clang", "-DCMAKE_CXX_COMPILER=clang++", "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_POSITION_INDEPENDENT_CODE=ON", "-DHERMES_ENABLE_DEBUGGER=OFF", "-DHERMES_ENABLE_TEST_SUITE=OFF", "-DHERMES_USE_STATIC_ICU=OFF", "-DCMAKE_BUILD_RPATH=$ORIGIN", "-DBUILD_SHARED_LIBS=OFF", "-DHERMES_BUILD_SHARED_JSI=OFF"];
/// ICU's libraries the Linux engine carries: Ubuntu 24.04's (the prebuild workflow's), what its build links.
const ICU_LINUX = ["libicuuc.so.74", "libicui18n.so.74", "libicudata.so.74"];
/// How Hermes and the engine are built on Windows: clang-cl (MSVC's own fails on HadesGC.cpp at this tag), CMake and
/// Ninja, as a release with no debugger and the CRT linked in (a clean Windows install need not have VC++ redist).
const HERMES_CMAKE = ["-G", "Ninja", "-DCMAKE_C_COMPILER=clang-cl", "-DCMAKE_CXX_COMPILER=clang-cl", "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded", "-DCMAKE_CXX_FLAGS=/DWIN32 /D_WINDOWS /W3 /GR /EHsc /D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH", "-DHERMES_ENABLE_DEBUGGER=OFF", "-DHERMES_ENABLE_TEST_SUITE=OFF"];
/// Windows ARM64's: the same, built on an ARM64 Windows machine (GitHub's windows-11-arm, MSVC's arm64 environment),
/// clang-cl told the target outright, whatever machine its own program is for.
const HERMES_CMAKE_ARM64 = HERMES_CMAKE.map((a) =>
  a.startsWith("-DCMAKE_CXX_FLAGS=") ? `${a} --target=aarch64-pc-windows-msvc` : a).concat(["-DCMAKE_C_FLAGS=--target=aarch64-pc-windows-msvc", "-DCMAKE_SYSTEM_PROCESSOR=ARM64"]);
/// client/hermes-host/engine/CMakeLists.txt makes the shell's import library for x64 (`/machine:x64`): that line, and what an
/// ARM64 build puts in its place in its own copy of the engine's sources (hermesSource). Not changed in the file itself:
/// the file is in every engine's key (Android's, Linux', Windows x64's), and a change to it alone would make all of them
/// anew. The next change to the engine's sources takes the machine from CMake there and drops this.
const ENGINE_MACHINE_ARM64 = { from: "/machine:x64", to: "/machine:arm64" };
/// The bsdtar Windows has (Git Bash's GNU tar takes C:\… for a remote host).
const TAR = osPlatform() === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/// Shipped `stillfail-pion`: the Pion station workspace, pinned toolchain, build scripts, and `base_codec`
/// (excluding tests and docs, but keeping `selftest.pion` which `packages/smoke` imports directly).
const PION_READER_INPUTS = [
  "pion/station/TOOLCHAIN",
  "pion/station/pion.toml",
  "pion/station/pion.lock",
  "pion/station/scripts/build.sh",
  "pion/station/scripts/ensure-pionc.sh",
  "pion/station/packages",
  "pion/base/packages/base_codec",
  ":(exclude,glob)pion/station/**/*_test.pion",
  ":(exclude,glob)pion/station/**/*_test.c",
  ":(exclude,glob)pion/base/packages/base_codec/**/*_test.pion",
  ":(exclude,glob)pion/station/**/AGENTS.md",
  ":(exclude,glob)pion/station/**/CLAUDE.md",
  ":(exclude,glob)pion/station/**/README.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/AGENTS.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/CLAUDE.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/README.md",
];
/// Full Pion station (`stillfail-station-pion`): isolated sibling workspace (`pion/station-main`),
/// shared reader/rule/base packages, and station i18n/brand inputs so edits to `pion/station-main`
/// or station i18n never invalidate `pion-reader`'s cache key.
const STATION_PION_INPUTS = [
  "pion/station/TOOLCHAIN",
  "pion/station/scripts/ensure-pionc.sh",
  "pion/station-main",
  "pion/station/packages/host_shim",
  "pion/station/packages/sqlite_ffi",
  "pion/station/packages/sql_db",
  "pion/station/packages/js_json",
  "pion/station/packages/jscase",
  "pion/station/packages/nodepath",
  "pion/station/packages/station_conv",
  "pion/station/packages/builders_core",
  "pion/station/packages/front_wire",
  "pion/station/packages/admit",
  "pion/station/packages/live_wire",
  "pion/station/packages/pieces",
  "pion/rules/packages",
  "pion/sched/packages/sched_core",
  "pion/base/packages/base_codec",
  "client/i18n/catalog/zh/station.json",
  "client/i18n/catalog/zh-TW/station.json",
  "client/i18n/catalog/en/station.json",
  "client/i18n/catalog/ja/station.json",
  "client/i18n/catalog/ko/station.json",
  "client/i18n/brand.ts",
  ":(exclude,glob)pion/station-main/**/*_test.pion",
  ":(exclude,glob)pion/station-main/**/*_test.c",
  ":(exclude,glob)pion/station-main/**/*-interop.mjs",
  ":(exclude,glob)pion/station-main/**/AGENTS.md",
  ":(exclude,glob)pion/station-main/**/CLAUDE.md",
  ":(exclude,glob)pion/station-main/**/README.md",
  ":(exclude,glob)pion/station/**/*_test.pion",
  ":(exclude,glob)pion/station/**/*_test.c",
  ":(exclude,glob)pion/station/**/AGENTS.md",
  ":(exclude,glob)pion/station/**/CLAUDE.md",
  ":(exclude,glob)pion/station/**/README.md",
  ":(exclude,glob)pion/rules/packages/**/*_test.pion",
  ":(exclude,glob)pion/rules/packages/**/AGENTS.md",
  ":(exclude,glob)pion/rules/packages/**/CLAUDE.md",
  ":(exclude,glob)pion/rules/packages/**/README.md",
  ":(exclude,glob)pion/sched/packages/sched_core/**/*_test.pion",
  ":(exclude,glob)pion/sched/packages/sched_core/**/AGENTS.md",
  ":(exclude,glob)pion/sched/packages/sched_core/**/CLAUDE.md",
  ":(exclude,glob)pion/sched/packages/sched_core/**/README.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/*_test.pion",
  ":(exclude,glob)pion/base/packages/base_codec/**/AGENTS.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/CLAUDE.md",
  ":(exclude,glob)pion/base/packages/base_codec/**/README.md",
];
/// The station host (`pion/station-host`, built as `stillfail-station-pion` on every platform): its own workspace and
/// pion.lock (whose std/net revision is its compiler), the station-main and pion/station packages it links, and every
/// input of the full Pion station above, so a change to either engine's shared code builds it again.
const STATION_HOST_INPUTS = [
  ...STATION_PION_INPUTS,
  "pion/station-host",
  "pion/station/packages",
  "pion/plugin_registry/packages/plugin_registry",
  "pion/plugin_sdk/packages/plugin_proto",
  ":(exclude,glob)pion/plugin_registry/**/*_test.pion",
  ":(exclude,glob)pion/plugin_sdk/**/*_test.pion",
  ":(exclude,glob)pion/station-host/**/*_test.pion",
  ":(exclude,glob)pion/station-host/**/*_test.c",
  ":(exclude,glob)pion/station-host/**/tests/**",
  ":(exclude,glob)pion/station-host/**/integration/**",
  ":(exclude,glob)pion/station-host/**/AGENTS.md",
  ":(exclude,glob)pion/station-host/**/CLAUDE.md",
  ":(exclude,glob)pion/station-host/**/README.md",
];
/// The core tests' stand-in station in Pion (`stillfail-pion-harness`): the full station's packages it drives and its own.
const PION_HARNESS_INPUTS = [
  ...STATION_PION_INPUTS,
  "pion/station-test-harness/build.sh",
  "pion/station-test-harness/pion.toml",
  "pion/station-test-harness/pion.lock",
  "pion/station-test-harness/packages/station_core_harness",
  ":(exclude,glob)pion/station-test-harness/**/AGENTS.md",
  ":(exclude,glob)pion/station-test-harness/**/CLAUDE.md",
  ":(exclude,glob)pion/station-test-harness/**/README.md",
];
type Target = "darwin-arm64" | "linux-x64" | "linux-arm64" | "win32-x64" | "win32-arm64" | "wasm32" | "android-arm64" | "ios-arm64" | "ios-sim-arm64";
type Part = {
  /// What the artifact holds.
  files: (target: Target) => string[];
  targets: Target[];
  /// The targets CI publishes (default: all).
  publish?: Target[];
  /// The variable its users read its main file from (`run`).
  env?: string;
  /// What goes into it, as git paths (by target when they differ); and how it is built, as data (both are in the key).
  inputs?: string[] | ((target: Target) => string[]);
  recipe: (target: Target) => unknown;
  /// Built with no Rust: the toolchain is not in its key. With its own zig: that one is (not ZIG).
  rust?: false;
  zig?: string;
  /// Its win32-x64 (and win32-arm64) is MSVC's (clang-cl's), built on a Windows machine, not MinGW's from a Mac: CI's
  /// prebuild workflow (win32-arm64 on GitHub's windows-11-arm, natively, its tests run there).
  msvc?: true;
  /// Built only by hand (`prebuild`), never by CI: a build of all its targets takes longer than a job may (ghostty-vt's
  /// eight, ~10 min), and what it is made of changes only as its pinned release does. CI's jobs fetch it, or fail saying
  /// to prebuild it; `ensure` and `missing` leave it out of their default.
  prebuilt?: true;
  /// Built into `out` (a fresh directory).
  build: (target: Target, out: string) => void;
};

const host = (): Target => {
  const os = osPlatform(), cpu = osArch();
  if (os === "darwin" && cpu === "arm64") return "darwin-arm64";
  if (os === "linux" && cpu === "x64") return "linux-x64";
  if (os === "linux" && cpu === "arm64") return "linux-arm64";
  if (os === "win32" && cpu === "x64") return "win32-x64";
  if (os === "win32" && cpu === "arm64") return "win32-arm64";
  throw new Error(`no native parts for ${os}-${cpu}`);
};
const TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-gnu",
  // (LLVM's MinGW, what zig's aarch64-windows-gnu links: Rust has no aarch64-pc-windows-gnu)
  "win32-arm64": "aarch64-pc-windows-gnullvm",
  "android-arm64": "aarch64-linux-android",
};
const TRIPLE = (t: Target): string => TRIPLES[t] ?? fail(`no Rust target for ${t}`);
const LINUX = (t: Target): boolean => t === "linux-x64" || t === "linux-arm64";
/// Windows', x64 or ARM64 (the mbui app's, MSVC's: the shell, the engine; ghostty-vt's MinGW build).
const WIN = (t: Target): boolean => t === "win32-x64" || t === "win32-arm64";
function fail(message: string): never {
  throw new Error(message);
}
const STATION: Target[] = ["darwin-arm64", "linux-x64", "linux-arm64"];
/// The station's own executables: Windows' too ("Windows", x64 and ARM64), named as it names them.
const STATION_BINS: Target[] = [...STATION, "win32-x64", "win32-arm64"];
const exe = (name: string) => (t: Target) => (WIN(t) ? `${name}.exe` : name);

/// A Rust crate of its own (station/native/*), for a station platform: Linux from a Mac with cargo-zigbuild, for
/// glibc 2.28 and later (Debian 10, Ubuntu 20.04, RHEL 8 on); Windows with it too, as MinGW's (napi-rs finds Node's
/// symbols in the process at run time, so no MSVC import library is needed). `name`: the file kept, by target.
function stationCrate(dir: string, artifact: (t: Target) => string, name: string | ((t: Target) => string), extra: string[] = []): Part {
  const named = (t: Target) => (typeof name === "string" ? name : name(t));
  return {
    files: (t) => [named(t)],
    targets: STATION,
    inputs: [dir, ...extra],
    recipe: (t) => ({ cargo: cargoCommand(t), artifact: artifact(t), name: named(t) }),
    build(t, out) {
      const target = stationTargetDir(dir, t);
      cargo(cargoCommand(t), join(ROOT, dir), { CARGO_TARGET_DIR: target, ...(WIN(t) ? noLibnode(target) : {}) });
      copyFileSync(join(target, TRIPLE(t), "release", artifact(t)), join(out, named(t)));
    },
  };
}
/// Concurrent station targets must not share Cargo's artifact lock in a CI job.
const stationTargetDir = (dir: string, t: Target) => targetDir(join(ROOT, dir, "target"), `${basename(dir)}-${t}`);

/// napi-build links a MinGW addon to libnode.dll, which Node does not have on Windows: its Node-API is in
/// the executable, and napi-sys (dyn-symbols, its default) looks every function up there when the addon loads. So it
/// is given an empty import library to link (nothing is taken from it) and a libnode.dll to find beside it.
function noLibnode(target: string): Record<string, string> {
  const dir = join(target, "no-libnode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "libnode.dll"), "");
  writeFileSync(join(dir, "libnode.a"), "!<arch>\n");
  return { LIBNODE_PATH: dir };
}
const cargoCommand = (t: Target, more: string[] = []) =>
  t === "darwin-arm64"
    ? ["build", "--release", "--locked", ...more, "--target", TRIPLE(t)]
    : ["zigbuild", "--release", "--locked", ...more, "--target", WIN(t) ? TRIPLE(t) : `${TRIPLE(t)}.2.28`];

/// The launcher's part: Windows' has its windowless start beside it (station/native/launcher/src/hidden.rs).
function withHidden(part: Part): Part {
  const hidden = "stillfail-station-w.exe";
  return {
    ...part,
    targets: STATION_BINS,
    env: "STILLFAIL_LAUNCHER",
    files: (t) => (WIN(t) ? [...part.files(t), hidden] : part.files(t)),
    build(t, out) {
      part.build(t, out);
      if (WIN(t)) copyFileSync(join(stationTargetDir("station/native/launcher", t), TRIPLE(t), "release", hidden), join(out, hidden));
    },
  };
}

/// The Windows screen helper's part: ships its LocalSystem service binary beside stillfail-screen.exe.
function withScreenService(part: Part): Part {
  const svc = "stillfail-screen-svc.exe";
  return {
    ...part,
    targets: ["win32-x64", "win32-arm64"],
    env: "STILLFAIL_SCREEN",
    files: (t) => [...part.files(t), svc],
    build(t, out) {
      part.build(t, out);
      copyFileSync(join(stationTargetDir("station/native/screen", t), TRIPLE(t), "release", svc), join(out, svc));
    },
  };
}

const MESH_LIB = (t: Target) => (t === "darwin-arm64" ? "libstillfail_mesh.dylib" : WIN(t) ? "stillfail_mesh.dll" : "libstillfail_mesh.so");

/// libghostty-vt (the app's terminal, the runner's copy of one's screen): Ghostty's source and dependency tarballs of a
/// release, whose minisign signatures (Ghostty's key, RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV) were
/// checked as the version was taken and whose sha256 is checked here, built with no network (`--system`, the deps) by
/// the zig that release asks for (its build.zig.zon's `minimum_zig_version`: its minor exactly), fetched here by its
/// own sha256 into the build directory, so no machine needs it installed. A static library and the headers; the web's
/// a module (wasm32-freestanding, ReleaseSmall, only what a terminal shown and typed into needs).
const GHOSTTY_VT = {
  version: "1.0.1",
  source: "333dfce97641ef9b536bb9e08907ad86abaaada50e8f7417b70d9284adef37aa",
  deps: "91a4e10960a52bf5bf4b15aa2a2cddaff8a89d6cd903d3055bda4fd17de3356d",
  zig: "0.17.0",
  zigs: {
    "aarch64-macos": "b607e9b9234790a008116ae5bdb71c6243b84b9fb42a53a9e70fde41c06c536a",
    "x86_64-windows": "b5663f69581dcf391293fbf16c06cb80d81d806545ce618b4d0bab7f0eb8c428",
  } as Record<string, string>,
};
/// zig's target of each of ours: macOS and iOS at the shell's oldest (APPLE_MIN), Android at the app's lowest API,
/// Linux for glibc 2.28 on (as the station's crates), Windows MinGW's (the runner's; whether the app's MSVC build links
/// it, or needs one of its own built on Windows, is for when the app's Windows terminal is made).
const GHOSTTY_VT_TARGETS: Partial<Record<Target, string>> = {
  "darwin-arm64": "aarch64-macos.11.0",
  "ios-arm64": "aarch64-ios.17.0",
  "ios-sim-arm64": "aarch64-ios.17.0-simulator",
  "android-arm64": `aarch64-linux-android.${ANDROID_API}`,
  "linux-x64": "x86_64-linux-gnu.2.28",
  "linux-arm64": "aarch64-linux-gnu.2.28",
  "win32-x64": "x86_64-windows-gnu",
  "win32-arm64": "aarch64-windows-gnu",
  wasm32: "wasm32-freestanding",
};
const GHOSTTY_VT_FLAGS = (t: Target): string[] =>
  t === "wasm32"
    ? ["-Doptimize=ReleaseSmall", "-Dvt-features=-all,+render-state,+input-encode,+selection,+color"]
    : ["-Doptimize=ReleaseFast", "-Dcpu=baseline"];
const ghosttyVtLib = (t: Target) => (t === "wasm32" ? "bin/ghostty-vt.wasm" : t === "win32-x64" ? "lib/ghostty-vt-static.lib" : t === "win32-arm64" ? "lib/ghostty-vt.lib" : "lib/libghostty-vt.a");
/// What else a target's archive must hold: Windows ARM64's DLL, which the app carries beside it (pion/app/scripts/win.sh
/// put; its import library, ghostty-vt.lib, is what terminal_ghostty.c's #pragma links). x64's list is as it was: its key.
const ghosttyVtMore = (t: Target): string[] => (t === "win32-arm64" ? ["bin/ghostty-vt.dll"] : []);
/// A file fetched into `dir` once, by its sha256.
function fetched(dir: string, url: string, sha256: string): string {
  const file = join(dir, basename(url));
  const sum = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
  if (!existsSync(file) || sum(file) !== sha256) {
    mkdirSync(dir, { recursive: true });
    run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", url, "-o", `${file}.part`]);
    const got = sum(`${file}.part`);
    if (got !== sha256) throw new Error(`${url}: sha256 ${got}, not ${sha256}`);
    renameSync(`${file}.part`, file);
  }
  return file;
}
function ghosttyVt(): Part {
  const v = GHOSTTY_VT;
  return {
    files: (t) => [ghosttyVtLib(t), ...ghosttyVtMore(t), ...(t === "wasm32" ? [] : ["include/ghostty/vt.h"])],
    targets: Object.keys(GHOSTTY_VT_TARGETS) as Target[],
    rust: false,
    zig: v.zig,
    prebuilt: true,
    recipe: (t) => ({ version: v.version, source: v.source, deps: v.deps, zig: v.zig, target: GHOSTTY_VT_TARGETS[t], flags: GHOSTTY_VT_FLAGS(t) }),
    build(t, out) {
      const zigHost = osPlatform() === "darwin" && osArch() === "arm64" ? "aarch64-macos" : osPlatform() === "win32" && osArch() === "x64" ? "x86_64-windows" : fail("ghostty-vt is built on an Apple Silicon Mac or on Windows");
      const work = join(BUILD(), "ghostty-vt");
      const at = `https://release.files.ghostty.org/libghostty-vt/${v.version}`;
      const source = fetched(work, `${at}/libghostty-vt-${v.version}.tar.gz`, v.source);
      const deps = fetched(work, `${at}/libghostty-vt-${v.version}-deps.tar.gz`, v.deps);
      const zipped = zigHost === "x86_64-windows";
      const zigArchive = fetched(work, `https://ziglang.org/download/${v.zig}/zig-${zigHost}-${v.zig}.${zipped ? "zip" : "tar.xz"}`, v.zigs[zigHost]!);
      const zig = join(work, `zig-${zigHost}-${v.zig}`, zipped ? "zig.exe" : "zig");
      if (!existsSync(zig)) run(TAR, ["-xf", zigArchive, "-C", work]);
      // (each target from the tarballs anew: zig's build writes into the source's own .zig-cache)
      const src = join(work, `src-${t}`);
      rmSync(src, { recursive: true, force: true });
      mkdirSync(src, { recursive: true });
      run(TAR, ["-xzf", source, "-C", src]);
      run(TAR, ["-xzf", deps, "-C", src]);
      run(zig, ["build", "--prefix", out, "--system", join(src, `libghostty-vt-${v.version}-deps`), `-Dtarget=${GHOSTTY_VT_TARGETS[t]}`, ...GHOSTTY_VT_FLAGS(t)], {
        cwd: join(src, `libghostty-vt-${v.version}`),
        env: { ...process.env, ZIG_GLOBAL_CACHE_DIR: join(work, "zig-cache") },
      });
      rmSync(src, { recursive: true, force: true });
    },
  };
}

/// A crate that links libghostty-vt where it is made for macOS, Linux or Windows: that build of it is in its key, and
/// its build is told where it is (GHOSTTY_VT_DIR, which the crate's build.rs reads). Windows on ARM64's is the DLL the
/// app carries (ghosttyVtMore), which the crate's build.rs links by its import library: the DLL goes beside the
/// executable in the artifact.
function withGhosttyVt(part: Part): Part {
  const linked = (t: Target) => t === "darwin-arm64" || LINUX(t) || WIN(t);
  const dll = "ghostty-vt.dll";
  return {
    ...part,
    files: (t) => (t === "win32-arm64" ? [...part.files(t), dll] : part.files(t)),
    recipe: (t) => ({ ...(part.recipe(t) as object), ...(linked(t) ? { ghosttyVt: key("ghostty-vt", t) } : {}), ...(t === "win32-arm64" ? { ghosttyVtDll: dll } : {}) }),
    build(t, out) {
      const before = process.env.GHOSTTY_VT_DIR;
      const dir = linked(t) ? ensure("ghostty-vt", t) : null;
      if (dir) process.env.GHOSTTY_VT_DIR = dir;
      try {
        part.build(t, out);
        if (dir && t === "win32-arm64") copyFileSync(join(dir, "bin", dll), join(out, dll));
      } finally { if (before === undefined) delete process.env.GHOSTTY_VT_DIR; else process.env.GHOSTTY_VT_DIR = before; }
    },
  };
}

const PARTS: Record<string, Part> = {
  "ghostty-vt": ghosttyVt(),
  // The station's iroh and image codecs, a Node addon ( §3); the core on Node (its tests,
  // the app's e2e peer) uses it too.
  mesh: {
    ...stationCrate("station/native/mesh", MESH_LIB, "mesh.node", ["client/shell/src/mesh.rs", "client/shell/src/screen_dgram.rs", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", ...VENDORED]),
    targets: STATION_BINS,
    env: "STILLFAIL_MESH_NATIVE",
  },
  // The TypeScript station's launcher (§2) and an agent's runner (§1).
  // On Windows with stillfail-station-w.exe beside it: the launcher as the logon task runs it, with no window.
  launcher: withHidden(stationCrate("station/native/launcher", exe("stillfail-station"), exe("stillfail-station"))),
  // With libghostty-vt linked (macOS, Linux, Windows), the screen of a terminal it keeps (its build.rs, src/ghostty.rs).
  runner: withGhosttyVt({ ...stationCrate("station/native/runner", exe("stillfail-runner"), exe("stillfail-runner")), targets: STATION_BINS, env: "STILLFAIL_RUNNER" }),
  // Independent out-of-band rescue daemon (station/native/rescue): minimal iroh mesh server installed outside <data>/app/.
  rescue: { ...stationCrate("station/native/rescue", exe("stillfail-rescue"), exe("stillfail-rescue"), ["vendor/noq-udp", "vendor/netwatch"]), targets: STATION_BINS, env: "STILLFAIL_RESCUE" },
  // Windows' display as the station's desktop screen, what still.fail Helper is on macOS,
  // with its optional LocalSystem service binary beside it for UAC / elevated windows / lock screen.
  screen: withScreenService(stationCrate("station/native/screen", () => "stillfail-screen.exe", "stillfail-screen.exe")),
  // Linux's native display capture, OpenH264/JPEG encoding, and input helper.
  "screen-linux": { ...stationCrate("station/native/screen-linux", () => "stillfail-screen-linux", "stillfail-screen-linux"), targets: ["linux-x64", "linux-arm64"], env: "STILLFAIL_SCREEN_LINUX" },
  // For the station's tests: the Rust station's cold storage as a command (test/cold-compat.test.ts), and a member's
  // client asking a station over iroh (tools/load: test/e2e.sh, compare.sh). This machine's only.
  "archive-rs": {
    ...stationCrate("station/test/archive-rs", () => "archive-rs", "archive-rs"),
    env: "ARCHIVE_RS",
    publish: ["darwin-arm64", "linux-x64"],
  },
  "station-load": { ...stationCrate("station/tools/load", () => "station-load", "station-load", VENDORED), env: "E2E_LOAD", publish: ["darwin-arm64"] },
  // The browser's PDF renderer worker (client/pdf-wasm): standalone Hayro wasm32 crate (does not touch client/Cargo.lock).
  "pdf-wasm": {
    files: () => ["pdf-worker.wasm"],
    targets: ["wasm32"],
    inputs: ["client/pdf-wasm"],
    recipe: () => ({ script: "client/pdf-wasm/build.sh" }),
    build(_t, out) {
      const target = targetDir(join(ROOT, "client/pdf-wasm/target"), "pdf-wasm");
      rustTarget("wasm32-unknown-unknown");
      run("sh", [join(ROOT, "client/pdf-wasm/build.sh"), out], { env: rustEnv({ CARGO_TARGET_DIR: target }) });
    },
  },
  // The browser's iroh (web/src/core/iroh-pkg): wasm-bindgen's module, by client/iroh-wasm/build.sh.
  "iroh-wasm": {
    files: () => ["stillfail_iroh_wasm.js", "stillfail_iroh_wasm.d.ts", "stillfail_iroh_wasm_bg.wasm", "stillfail_iroh_wasm_bg.wasm.d.ts"],
    targets: ["wasm32"],
    inputs: ["client/iroh-wasm", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "client/Cargo.toml", "client/Cargo.lock", ...VENDORED],
    recipe: () => ({ script: "client/iroh-wasm/build.sh" }),
    build(_t, out) {
      const target = targetDir(join(ROOT, "client/target"), "iroh-wasm");
      rustTarget("wasm32-unknown-unknown");
      run("sh", [join(ROOT, "client/iroh-wasm/build.sh"), out], { env: rustEnv({ CARGO_TARGET_DIR: target }) });
      for (const f of ["built.js", "built.d.ts"]) rmSync(join(out, f), { force: true });
    },
  },
  // The core's native shell (client/shell): HTTP, the cloud's socket, files, SQLite and iroh, behind a C ABI. Android's,
  // and the mbui app's on Windows (MSVC's: a DLL and its import library, which the engine links) and Linux (a shared
  // library the app links beside the engine).
  shell: {
    // Windows': with its tests, built beside it, for a Windows machine to run (CI's natives-win)
    files: (t) => (WIN(t) ? ["stillfail_shell.dll", "stillfail_shell.dll.lib", "tests"] : ["libstillfail_shell.so"]),
    targets: ["android-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"],
    msvc: true,
    inputs: ["client/shell", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "client/Cargo.toml", "client/Cargo.lock", "vendor/libadb", ...VENDORED],
    recipe: (t) =>
      WIN(t) ? { cargo: shellTests(t), rustflags: SHELL_WIN_RUSTFLAGS, xwin: XWIN }
      : LINUX(t) ? { cargo: shellLinux(t) }
      : { ndk: NDK, api: ANDROID_API, cargo: shellCommand(), rustflags: SHELL_RUSTFLAGS },
    build(t, out) {
      const target = targetDir(join(ROOT, "client/target"), "shell");
      if (WIN(t)) return shellWin(t, out);
      if (LINUX(t)) return shellLinuxBuild(t, target, out);
      cargo(shellCommand(), join(ROOT, "client"), { CARGO_TARGET_DIR: target, ...ndkEnv() });
      copyFileSync(join(target, "aarch64-linux-android/release/libstillfail_shell.so"), join(out, "libstillfail_shell.so"));
    },
  },
  // The station's reader in Pion (pion/station/packages/smoke: station/test/reader-modes.ts), for every station: built with
  // the pinned pionc toolchain (pion/station/scripts/build.sh: zig for Linux and Windows, on a Mac or a Linux x86-64
  // machine), linked against the shell's static library (shell-apple's on the Mac, shell-station's elsewhere).
  "pion-reader": {
    files: (t) => [exe("stillfail-pion")(t)],
    targets: STATION_BINS,
    env: "STILLFAIL_PION_READER",
    rust: false,
    inputs: PION_READER_INPUTS,
    recipe: (t) => ({ pion: "native release", shell: t === "darwin-arm64" ? key("shell-apple", t) : key("shell-station", t) }),
    build(t, out) {
      const mac = osPlatform() === "darwin" && osArch() === "arm64";
      const linux = osPlatform() === "linux" && osArch() === "x64";
      if (!mac && !(linux && t !== "darwin-arm64")) {
        throw new Error(`the pion reader for ${t} is built on an Apple Silicon Mac${t !== "darwin-arm64" ? " or a Linux x86-64 machine" : ""}`);
      }
      const shell = ensure(t === "darwin-arm64" ? "shell-apple" : "shell-station", t);
      const env: NodeJS.ProcessEnv = { ...process.env, SHELL_LIB: join(shell, "libstillfail_shell.a"), PION_REQUIRE_PINNED: "1" };
      for (const k of ["PIONC", "PION_QBE", "PION_RT_DIR", "PION_REPO_URL", "ZIG_BIN"]) delete env[k];
      run("bash", [join(ROOT, "pion/station/scripts/build.sh"), t, join(out, exe("stillfail-pion")(t))], { env });
    },
  },
  // The station in Pion, `stillfail-station-pion`: the station host (pion/station-host/scripts/build.sh, its pion.lock's
  // compiler) on every platform. Linked against libstillfail_shell.a (`shell-apple-station` on macOS, `shell-station`
  // elsewhere); build.sh refuses a binary that links anything but the system's. Bundled beside
  // Node and enabled only on explicit `config.json` `"engine": "pion"` opt-in.
  "station-pion": {
    files: (t) => [exe("stillfail-station-pion")(t)],
    targets: STATION_BINS,
    publish: STATION_BINS,
    env: "STILLFAIL_STATION_PION",
    rust: false,
    inputs: STATION_HOST_INPUTS,
    recipe: (t) => ({
      pionStationHost: "native release",
      shell: t === "darwin-arm64" ? key("shell-apple-station", t) : key("shell-station", t),
    }),
    build(t, out) {
      const mac = osPlatform() === "darwin" && osArch() === "arm64";
      const linux = osPlatform() === "linux" && osArch() === "x64";
      if (!mac && !(linux && t !== "darwin-arm64")) {
        throw new Error(`the pion station for ${t} is built on an Apple Silicon Mac${t !== "darwin-arm64" ? " or a Linux x86-64 machine" : ""}`);
      }
      const shell = ensure(t === "darwin-arm64" ? "shell-apple-station" : "shell-station", t);
      const env: NodeJS.ProcessEnv = { ...process.env, SHELL_LIB: join(shell, "libstillfail_shell.a"), PION_REQUIRE_PINNED: "1" };
      for (const k of ["PIONC", "PION_QBE", "PION_RT_DIR", "PION_REPO_URL", "PION_TOOLCHAIN_FILE", "ZIG_BIN"]) delete env[k];
      run("bash", [join(ROOT, "pion/station-host/scripts/build.sh"), t, join(out, exe("stillfail-station-pion")(t))], { env });
    },
  },
  // `stillfail-cli` (pion/cli), the station's one small native command: each job's `stillfail-job` on every platform
  // (station/src/platform/processes.ts `installJobCli`) and what `stillfail` does (bin/stillfail, bin/stillfail.cmd). Pure Pion with the pinned pionc and zig (pion/cli/scripts/
  // build.sh), on a Mac or a Linux x86-64 machine; it links nothing but the system's, no shell library.
  cli: {
    files: (t) => [exe("stillfail-cli")(t)],
    targets: STATION_BINS,
    publish: STATION_BINS,
    env: "STILLFAIL_CLI",
    rust: false,
    inputs: [
      "pion/cli",
      "pion/station/TOOLCHAIN",
      "pion/station/scripts/ensure-pionc.sh",
      ":(exclude,glob)pion/cli/**/*_test.pion",
      ":(exclude,glob)pion/cli/**/AGENTS.md",
      ":(exclude,glob)pion/cli/**/CLAUDE.md",
      ":(exclude,glob)pion/cli/scripts/test.sh",
      ":(exclude,glob)pion/cli/scripts/fake_station.py",
      ":(exclude,glob)pion/cli/scripts/parity-stillfail.sh",
      ":(exclude,glob)pion/cli/scripts/reference-stillfail.sh",
    ],
    recipe: () => ({ pion: "native release" }),
    build(t, out) {
      const mac = osPlatform() === "darwin" && osArch() === "arm64";
      const linux = osPlatform() === "linux" && osArch() === "x64";
      if (!mac && !(linux && t !== "darwin-arm64")) {
        throw new Error(`stillfail-cli for ${t} is built on an Apple Silicon Mac${t !== "darwin-arm64" ? " or a Linux x86-64 machine" : ""}`);
      }
      const env: NodeJS.ProcessEnv = { ...process.env, PION_REQUIRE_PINNED: "1" };
      for (const k of ["PIONC", "PION_QBE", "PION_RT_DIR", "PION_REPO_URL", "PION_TOOLCHAIN_FILE", "ZIG_BIN", "CLI_HOST_CC"]) delete env[k];
      run("bash", [join(ROOT, "pion/cli/scripts/build.sh"), t, join(out, exe("stillfail-cli")(t))], { env });
    },
  },
  // The core tests' stand-in station in Pion (pion/station-test-harness/packages/station_core_harness, `--builder
  // harness-*`): the station's own Pion code driven over line JSON by client/core-ts/test/harness.ts, built as
  // station-pion is (build.sh --core), for this machine's tests and CI's check-core alone.
  "pion-harness": {
    files: (t) => [exe("stillfail-pion-harness")(t)],
    targets: ["darwin-arm64", "linux-x64"],
    publish: ["linux-x64"],
    env: "STILLFAIL_PION_HARNESS",
    rust: false,
    inputs: PION_HARNESS_INPUTS,
    recipe: (t) => ({ pionHarness: "native release", shell: t === "darwin-arm64" ? key("shell-apple-station", t) : key("shell-station", t) }),
    build(t, out) {
      const mac = osPlatform() === "darwin" && osArch() === "arm64";
      const linux = osPlatform() === "linux" && osArch() === "x64";
      if (!mac && !(linux && t !== "darwin-arm64")) {
        throw new Error(`the pion harness for ${t} is built on an Apple Silicon Mac${t !== "darwin-arm64" ? " or a Linux x86-64 machine" : ""}`);
      }
      const shell = ensure(t === "darwin-arm64" ? "shell-apple-station" : "shell-station", t);
      const env: NodeJS.ProcessEnv = { ...process.env, SHELL_LIB: join(shell, "libstillfail_shell.a"), PION_REQUIRE_PINNED: "1" };
      for (const k of ["PIONC", "PION_QBE", "PION_RT_DIR", "PION_REPO_URL", "ZIG_BIN"]) delete env[k];
      run("bash", [join(ROOT, "pion/station-test-harness/build.sh"), "--core", t, join(out, exe("stillfail-pion-harness")(t))], { env });
    },
  },
  // The shell (client/shell) as a static library for the stations that are not Macs, the reader's (above): built on a
  // Mac with zig, as the station's crates are (Linux for glibc 2.28 on, Windows MinGW's).
  "shell-station": {
    files: () => ["libstillfail_shell.a"],
    targets: ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64"],
    inputs: ["client/shell", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "client/Cargo.toml", "client/Cargo.lock", "vendor/libadb", ...VENDORED],
    recipe: (t) => ({ cargo: shellStation(t) }),
    build(t, out) {
      const target = targetDir(join(ROOT, "client/target"), "shell-station");
      rustTarget(TRIPLE(t));
      run("cargo-zigbuild", shellStation(t), { cwd: join(ROOT, "client"), env: rustEnv({ CARGO_TARGET_DIR: target }) });
      copyFileSync(join(target, TRIPLE(t), "release/libstillfail_shell.a"), join(out, "libstillfail_shell.a"));
    },
  },
  // The core's shell for the mbui app on Apple (scripts/core.sh shell's): the crate as a static library, with what it
  // needs of the system (rustc's native-static-libs), for macOS (rustc's oldest, 11.0, below the app's 12.0) and iOS (17.0, a
  // device's and the simulator's). Built on a Mac by CI's natives job, fetched by the mbui app's builds: built in each
  // build, it was 160-240 s of the macOS job's 440-580 s (its cache by the shell's sources never kept, 2026-10-23).
  "shell-apple": {
    files: () => ["libstillfail_shell.a", "libstillfail_shell.libs"],
    targets: ["darwin-arm64", "ios-arm64", "ios-sim-arm64"],
    inputs: ["client/shell", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "client/Cargo.toml", "client/Cargo.lock", "vendor/libadb", ...VENDORED],
    recipe: (t) => ({ cargo: shellApple(t), min: APPLE_MIN[t], c: appleCOldest(t) }),
    build(t, out) {
      const triple = APPLE_TRIPLES[t]!;
      // Separate Cargo target dir per Apple target so concurrent ios-arm64 / ios-sim-arm64 / darwin-arm64 builds
      // never block on Cargo's artifact directory lock.
      const target = targetDir(join(ROOT, "client/target"), `shell-apple-${t}`);
      rustTarget(triple);
      // (macOS's oldest is rustc's own, no MACOSX_DEPLOYMENT_TARGET: that is the host's too, and Xcode 27's ld links
      // the build's proc-macros for 12.0 so that dyld refuses them, "mis-aligned LINKEDIT string pool": E0463 on the CI Mac.
      // The C its crates build (ring's assembly, sqlite) is told the same oldest for the target alone: left to the
      // SDK's own, it was for macOS 27.0, below which the linker warned, 2026-10-24)
      const env = rustEnv({ CARGO_TARGET_DIR: target, ...appleCOldest(t) });
      // (the crate itself built again, its dependencies kept: rustc says what it links only when it builds it)
      run("cargo", ["clean", "--release", "-p", "stillfail-shell", "--target", triple], { cwd: join(ROOT, "client"), env });
      const done = spawnSync("cargo", shellApple(t), { cwd: join(ROOT, "client"), env, encoding: "utf8", stdio: ["ignore", "inherit", "pipe"] });
      process.stderr.write(done.stderr ?? "");
      if (done.status !== 0) throw new Error(`cargo ${shellApple(t).join(" ")}: exit ${done.status ?? done.signal}`);
      const libs = /native-static-libs: (.*)/.exec(done.stderr ?? "")?.[1];
      if (!libs) throw new Error("shell-apple: rustc said no native-static-libs");
      copyFileSync(join(target, triple, "release/libstillfail_shell.a"), join(out, "libstillfail_shell.a"));
      writeFileSync(join(out, "libstillfail_shell.libs"), libs.trim() + "\n");
    },
  },
  // The station-enabled Apple shell (`--features station`, adding `image.thumb` image codecs): used only by
  // `station-pion` on darwin-arm64 (Linux/Windows stations use `shell-station`, which also enables `station`), so
  // macOS/iOS apps and `pion-reader` (`shell-apple`) keep 0 KB image codec overhead and an unchanged recipe.
  "shell-apple-station": {
    files: () => ["libstillfail_shell.a", "libstillfail_shell.libs"],
    targets: ["darwin-arm64"],
    publish: ["darwin-arm64"],
    inputs: ["client/shell", "libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "client/Cargo.toml", "client/Cargo.lock", "vendor/libadb", ...VENDORED],
    recipe: (t) => ({ cargo: shellAppleStation(t), min: APPLE_MIN[t], c: appleCOldest(t) }),
    build(t, out) {
      const triple = APPLE_TRIPLES[t]!;
      const target = targetDir(join(ROOT, "client/target"), "shell-apple-station");
      rustTarget(triple);
      const env = rustEnv({ CARGO_TARGET_DIR: target, ...appleCOldest(t) });
      run("cargo", ["clean", "--release", "-p", "stillfail-shell", "--target", triple], { cwd: join(ROOT, "client"), env });
      const done = spawnSync("cargo", shellAppleStation(t), { cwd: join(ROOT, "client"), env, encoding: "utf8", stdio: ["ignore", "inherit", "pipe"] });
      process.stderr.write(done.stderr ?? "");
      if (done.status !== 0) throw new Error(`cargo ${shellAppleStation(t).join(" ")}: exit ${done.status ?? done.signal}`);
      const libs = /native-static-libs: (.*)/.exec(done.stderr ?? "")?.[1];
      if (!libs) throw new Error("shell-apple-station: rustc said no native-static-libs");
      copyFileSync(join(target, triple, "release/libstillfail_shell.a"), join(out, "libstillfail_shell.a"));
      writeFileSync(join(out, "libstillfail_shell.libs"), libs.trim() + "\n");
    },
  },
  // The core's engine (client/hermes-host/engine: one source, its C API engine.h the app's core host calls): Hermes and the core's loop
  // on it, linked to the shell. Android's: hermes-android's libhermes.so (HERMES.rn) with the JSI built beside it, the
  // NDK's CMake (client/hermes-host/engine/android). Windows': Hermes built from its source (HERMES) with clang-cl, static, in one
  // DLL with the loop; with that build's hermesc, for the core's bytecode. Linux's: the same from its source with
  // clang, in one shared library, ICU's beside it (HERMES_LINUX_CMAKE).
  engine: {
    // With the NDK's C++ runtime it was linked against, which the CMake build packs.
    files: (t) =>
      t === "win32-x64" ? ["stillfail_engine.dll", "stillfail_engine.lib", "hermesc.exe"]
      // (no hermesc of its own: the core's bytecode is the same whatever machine compiles it, and the arm64 app is
      // built on x64 Windows, which runs win32-x64's: pion/app/scripts/win.sh)
      : t === "win32-arm64" ? ["stillfail_engine.dll", "stillfail_engine.lib"]
      : LINUX(t) ? ["libstillfail_engine.so", "hermesc", ...ICU_LINUX]
      : ["libjsi.so", "libstillfail_hermes.so", "libc++_shared.so"],
    targets: ["android-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"],
    msvc: true,
    inputs: ["client/hermes-host/engine"],
    recipe: (t) =>
      t === "win32-x64" ? { hermes: HERMES, cmake: HERMES_CMAKE, targets: ["stillfail_engine", "hermesc"] }
      : t === "win32-arm64" ? { hermes: HERMES, cmake: HERMES_CMAKE_ARM64, targets: ["stillfail_engine"], machine: ENGINE_MACHINE_ARM64 }
      : LINUX(t) ? { hermes: HERMES, cmake: HERMES_LINUX_CMAKE, targets: ["stillfail_engine", "hermesc"] }
      : { ndk: NDK, api: ANDROID_API, hermes: HERMES.rn, cmake: ENGINE_ANDROID_CMAKE },
    build(t, out) {
      if (WIN(t)) return engineWin(t, out);
      if (LINUX(t)) return engineLinux(t, out);
      engineAndroid(out);
    },
  },
  // still.fail Helper (station/native/helper §4): the station's macOS app for what macOS
  // grants an app (the screen), Swift built with the Mac's Xcode, put in its bundle with its
  // Info.plist and still.fail's icon (its permission window and System Settings show it) and signed ad hoc (a
  // release signs it again, scripts/station-bundle.sh).
  helper: {
    files: () => [HELPER_APP],
    targets: ["darwin-arm64"],
    env: "STILLFAIL_HELPER",
    inputs: ["station/native/helper", "vendor/PermissionFlow", "vendor/serve-sim"],
    recipe: () => ({ swift: SWIFT_BUILD, app: HELPER_APP, agentDesktop: AGENT_DESKTOP["darwin-arm64"] }),
    build(_t, out) {
      const dir = join(ROOT, "station/native/helper");
      const scratch = process.env.CARGO_TARGET_DIR ? join(process.env.CARGO_TARGET_DIR, "native", "helper") : join(dir, ".build");
      run("swift", [...SWIFT_BUILD, "--scratch-path", scratch], { cwd: dir });
      const app = join(out, HELPER_APP);
      mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
      copyFileSync(swiftProduct(scratch, "stillfail-helper"), join(app, "Contents/MacOS/stillfail-helper"));
      copyFileSync(join(dir, "Info.plist"), join(app, "Contents/Info.plist"));
      const iconset = join(out, "AppIcon.iconset");
      mkdirSync(iconset);
      for (const size of [16, 32, 128, 256, 512]) {
        for (const scale of [1, 2]) {
          const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
          run("sips", ["-z", String(size * scale), String(size * scale), join(ROOT, HELPER_ICON), "--out", join(iconset, name)], { stdio: ["ignore", "ignore", process.stderr] });
        }
      }
      mkdirSync(join(app, "Contents/Resources"), { recursive: true });
      run("iconutil", ["-c", "icns", iconset, "-o", join(app, "Contents/Resources/AppIcon.icns")]);
      // An iPhone Duo's hinge, run inside the simulator (vendor/serve-sim SimDuoHID); a Mac without its SDK builds none, and
      // its poses are not offered.
      try {
        const sdk = execFileSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], { encoding: "utf8" }).trim();
        run("xcrun", ["--sdk", "iphonesimulator", "clang", "-arch", "arm64", "-mios-simulator-version-min=15.0", "-isysroot", sdk, "-fobjc-arc", "-framework", "Foundation", "-Wl,-adhoc_codesign", "-o", join(app, "Contents/Resources/stillfail-duo-hid"), join(ROOT, "vendor/serve-sim/Sources/SimDuoHID/main.m")], {});
      } catch (error) {
        console.error(`native: no iPhone Duo hinge in the helper: ${(error as Error).message}`);
      }
      rmSync(iconset, { recursive: true });
      writeFileSync(join(app, "Contents/PkgInfo"), "APPL????");
      // agent-desktop beside its executable (Ui.swift): run by the app, it has the app's grants. Signed before the
      // app, which seals it (a release signs them again in the same order, scripts/station-bundle.sh).
      const tree = ensure("agent-desktop", "darwin-arm64");
      for (const f of AGENT_DESKTOP_FILES.darwin) {
        copyFileSync(join(tree, f), join(app, "Contents/MacOS", f));
        run("codesign", ["--force", "--sign", "-", "--identifier", `fail.still.${f}`, join(app, "Contents/MacOS", f)]);
      }
      run("codesign", ["--force", "--sign", "-", "--identifier", "fail.still.helper", app]);
    },
  },
  // agent-desktop (vercel-labs/agent-desktop, Apache-2.0): the apps' accessibility trees, read and acted on by ref
  // ("Agents on a screen"). Its release's own build, checked against the SHA-256 its
  // checksums.txt gives: still.fail Helper carries macOS's, the station Windows' beside stillfail-screen.exe.
  "agent-desktop": {
    files: (t) => (WIN(t) ? AGENT_DESKTOP_FILES.win32 : AGENT_DESKTOP_FILES.darwin),
    targets: ["darwin-arm64", "win32-x64", "win32-arm64"],
    env: "STILLFAIL_AGENT_DESKTOP",
    rust: false,
    recipe: (t) => AGENT_DESKTOP[t] ?? null,
    build(t, out) {
      const { url, sha256 } = AGENT_DESKTOP[t] ?? fail(`no agent-desktop for ${t}`);
      const tgz = join(out, "agent-desktop.tar.gz");
      run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", url, "-o", tgz]);
      const got = createHash("sha256").update(readFileSync(tgz)).digest("hex");
      if (got !== sha256) throw new Error(`${url}: sha256 ${got}, not ${sha256}`);
      run(TAR, ["-xzf", tgz, "-C", out]);
      rmSync(tgz);
    },
  },
  // iroh's relay in dev mode, for the core's mesh tests (client/core-ts/test/mesh.test.ts): n0's own build, the
  // version still.fail's relays run (cloud/Dockerfile).
  "iroh-relay": {
    files: () => ["iroh-relay"],
    targets: ["darwin-arm64", "linux-x64", "linux-arm64"],
    env: "STILLFAIL_RELAY_BIN",
    recipe: (t) => RELAY[t] ?? null,
    build(t, out) {
      const { url, sha256 } = RELAY[t] ?? fail(`no relay for ${t}`);
      const tgz = join(out, "relay.tar.gz");
      run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", url, "-o", tgz]);
      const got = createHash("sha256").update(readFileSync(tgz)).digest("hex");
      if (got !== sha256) throw new Error(`${url}: sha256 ${got}, not ${sha256}`);
      run("tar", ["-xzf", tgz, "-C", out]);
      rmSync(tgz);
    },
  },
  // still.fail's own relay (libs/mesh-transport's mesh-relay), for the side runs' tests of it
  // (station/side/mesh-relay-daemon.test.ts, cloud/side/mesh-relay.test.ts): built where it runs, published nowhere
  // (`publish: []`, so no CI job builds or fetches it for a release).
  "mesh-relay": {
    files: () => ["mesh-relay"],
    targets: ["darwin-arm64", "linux-x64", "linux-arm64"],
    publish: [],
    env: "STILLFAIL_MESH_RELAY_BIN",
    inputs: ["libs/mesh-transport/src", "libs/mesh-transport/Cargo.toml", "libs/mesh-transport/Cargo.lock", ...VENDORED],
    // (the same key wherever it is built: which cargo builds it is the machine's, not what it is made of)
    recipe: (t) => ({ cargo: cargoCommand(t, ["--bin", "mesh-relay"]) }),
    build(t, out) {
      const target = stationTargetDir("libs/mesh-transport", t);
      cargo(meshRelayCargo(t), join(ROOT, "libs/mesh-transport"), { CARGO_TARGET_DIR: target });
      copyFileSync(join(target, TRIPLE(t), "release", "mesh-relay"), join(out, "mesh-relay"));
    },
  },
};
/// mesh-relay's build: cargo's own on a machine of its target (a Mac, a Linux of the target's), else cross-built.
const meshRelayCargo = (t: Target) =>
  t === "darwin-arm64" || (osPlatform() === "linux" && host() === t)
    ? ["build", "--release", "--locked", "--bin", "mesh-relay", "--target", TRIPLE(t)]
    : cargoCommand(t, ["--bin", "mesh-relay"]);
const RELAY_URL = (triple: string) => `https://github.com/n0-computer/iroh/releases/download/v1.1.0/iroh-relay-v1.1.0-${triple}.tar.gz`;
const RELAY: Record<string, { url: string; sha256: string }> = {
  "darwin-arm64": { url: RELAY_URL("aarch64-apple-darwin"), sha256: "abe9606e28749b7be4b602cbf48a7795755dfe484ccc9ff6f17a9c1b3cfd5c3f" },
  "linux-x64": { url: RELAY_URL("x86_64-unknown-linux-musl"), sha256: "9a68108b824e4164ad2eec729cf0e8167e4cb50581cb745a242bace135df7614" },
  "linux-arm64": { url: RELAY_URL("aarch64-unknown-linux-musl"), sha256: "1b4261b6dd0d17ae9a7516aa6d122b296a77678bac174ce30262702c9f91cb00" },
};
const AGENT_DESKTOP_VERSION = "1.0.2";
const AGENT_DESKTOP_URL = (triple: string) => `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP_VERSION}/agent-desktop-v${AGENT_DESKTOP_VERSION}-${triple}.tar.gz`;
const AGENT_DESKTOP: Record<string, { url: string; sha256: string }> = {
  "darwin-arm64": { url: AGENT_DESKTOP_URL("aarch64-apple-darwin"), sha256: "7bee385196d7b478de80cf05ca4304aaa38f0eba593b3406ad3c247c1773be19" },
  "win32-x64": { url: AGENT_DESKTOP_URL("x86_64-pc-windows-msvc"), sha256: "2186c76e7df197c0e67365e45d36d869f74714c56bb8a73817e2a66f3e18e222" },
  "win32-arm64": { url: AGENT_DESKTOP_URL("aarch64-pc-windows-msvc"), sha256: "a0ecd6e17e60a0bcfbb45533a72f2d3a7a73508769588273ef08b0477d2b9687" },
};
/// What its archives hold: the command, and on macOS the helper it starts beside itself (the clipboard's).
const AGENT_DESKTOP_FILES = { darwin: ["agent-desktop", "agent-desktop-macos-helper"], win32: ["agent-desktop.exe"] };
const SWIFT_BUILD = ["build", "-c", "release", "--arch", "arm64"];
/// Where `swift build` put a release product: SwiftPM's own build system's place, or (Swift 6.4's swift-build) its
/// `out/Products/Release`; the newer where a scratch path has both.
const swiftProduct = (scratch: string, name: string) =>
  [join(scratch, "arm64-apple-macosx/release", name), join(scratch, "out/Products/Release", name)]
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? join(scratch, "arm64-apple-macosx/release", name);
const HELPER_APP = "still.fail Helper.app";
const APPLE_TRIPLES: Partial<Record<Target, string>> = { "darwin-arm64": "aarch64-apple-darwin", "ios-arm64": "aarch64-apple-ios", "ios-sim-arm64": "aarch64-apple-ios-sim" };
/// (macOS: rustc's for aarch64-apple-darwin, below the app's 12.0)
const APPLE_MIN: Partial<Record<Target, string>> = { "darwin-arm64": "11.0", "ios-arm64": "17.0", "ios-sim-arm64": "17.0" };
/// What tells an Apple target's C (the cc crate's) its oldest system: iOS by IPHONEOS_DEPLOYMENT_TARGET (not the host's),
/// macOS by its target's CFLAGS alone (MACOSX_DEPLOYMENT_TARGET is the host's too: shell-apple's build above).
const appleCOldest = (t: Target): Record<string, string> =>
  t === "darwin-arm64"
    ? { CFLAGS_aarch64_apple_darwin: `-mmacosx-version-min=${APPLE_MIN[t]}` }
    : { IPHONEOS_DEPLOYMENT_TARGET: APPLE_MIN[t]! };
/// The shell's static library for Apple, as scripts/core.sh shell makes it (the crate untouched: a staticlib by rustc),
/// rebuilt so that rustc says what it links (--print native-static-libs, said only when it builds)
const shellApple = (t: Target) => [
  "rustc", "--locked", "--release", "-p", "stillfail-shell", "--lib", "--crate-type", "staticlib", "--target", APPLE_TRIPLES[t]!,
  "--", "--print", "native-static-libs",
];
const shellAppleStation = (t: Target) => [
  "rustc", "--locked", "--release", "-p", "stillfail-shell", "--features", "station", "--lib", "--crate-type", "staticlib", "--target", APPLE_TRIPLES[t]!,
  "--", "--print", "native-static-libs",
];
/// The shell as a static library for a station that is not a Mac (cargo-zigbuild's rustc: `cargo zigbuild` builds what the
/// manifest says, a cdylib and an rlib; Linux for glibc 2.28 on). Includes `--features station` (`image.thumb`).
const shellStation = (t: Target) => [
  "rustc", "--locked", "--release", "-p", "stillfail-shell", "--features", "station", "--lib", "--crate-type", "staticlib",
  "--target", WIN(t) ? TRIPLE(t) : `${TRIPLE(t)}.2.28`,
];
const SHELL_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384";
const shellCommand = () => [
  "rustc", "--locked", "-p", "stillfail-shell", "--lib", "--crate-type", "cdylib", "--target", "aarch64-linux-android", "--release",
  // Named by its file (SONAME): the engine that links it is then given its name, not where it was built.
  "--", "-C", "link-arg=-Wl,-soname,libstillfail_shell.so",
];
/// The Linux shell: the crate's cdylib, built on Linux (the prebuild workflow's Ubuntu: glibc 2.39, as the app's GTK 4 needs a
/// system that new anyway), named by its file as Android's.
const shellLinux = (t: Target) => [
  "rustc", "--locked", "-p", "stillfail-shell", "--lib", "--crate-type", "cdylib", "--target", TRIPLE(t), "--release",
  "--", "-C", "link-arg=-Wl,-soname,libstillfail_shell.so",
];
function shellLinuxBuild(t: Target, target: string, out: string) {
  if (osPlatform() !== "linux" || host() !== t) throw new Error(`shell ${t} is built on a Linux ${t} machine (the prebuild workflow's)`);
  rustTarget(TRIPLE(t));
  cargo(shellLinux(t), join(ROOT, "client"), { CARGO_TARGET_DIR: target });
  copyFileSync(join(target, TRIPLE(t), "release/libstillfail_shell.so"), join(out, "libstillfail_shell.so"));
}
/// The Windows shell: the crate's cdylib (a DLL with its import library, which the engine links) and its tests, in one
/// build, the tests' (whose library is the DLL: the crate has no dev-dependency to build what is below it with other
/// features), not run (a Mac builds them; CI's Windows runs them). Two builds took 2 of the 8 minutes, 2026-10-23.
/// Rust's target of each Windows one (MSVC's).
const WIN_TRIPLES: Partial<Record<Target, string>> = { "win32-x64": "x86_64-pc-windows-msvc", "win32-arm64": "aarch64-pc-windows-msvc" };
const WIN_TRIPLE = (t: Target): string => WIN_TRIPLES[t] ?? fail(`no Windows target for ${t}`);
const shellTests = (t: Target) => ["test", "--release", "--locked", "-p", "stillfail-shell", "--target", WIN_TRIPLE(t), "--no-run", "--message-format=json-render-diagnostics"];
const SHELL_WIN_RUSTFLAGS = "-C target-feature=+crt-static";
/// cargo-xwin, which cross-builds the Windows parts on a Mac with the Windows SDK and MSVC's CRT (Microsoft's, which it
/// downloads: xwin), clang-cl and lld-link (Homebrew's llvm and lld).
const XWIN = "0.23.1";
/// Where a development machine keeps the cross-builds' tools and output (cargo-xwin, the SDK, cargo's target, Hermes's
/// checkout and builds): beside the cache, shared by every worktree, so a change builds only what it changed.
const BUILD = () => process.env.STILLFAIL_NATIVE_BUILD ?? join(CACHE, ".build");
const LLVM = "/opt/homebrew/opt/llvm/bin";
/// cargo-xwin's environment on a Mac (installed into BUILD once): the SDK it keeps there, clang-cl first on PATH.
function xwinEnv(): { XWIN_CACHE_DIR: string; PATH: string } {
  const tools = join(BUILD(), "tools");
  const env = { XWIN_CACHE_DIR: join(BUILD(), "xwin"), PATH: [join(tools, "bin"), join(homedir(), ".cargo/bin"), LLVM, "/opt/homebrew/bin", process.env.PATH].join(delimiter) };
  rustTarget();
  if (!existsSync(join(tools, "bin", "cargo-xwin"))) {
    if (!existsSync(join(LLVM, "clang-cl"))) throw new Error("cross-building for Windows needs Homebrew's llvm and lld (brew install llvm lld)");
    run("cargo", ["install", "--locked", "--root", tools, "cargo-xwin", "--version", XWIN], { env: rustEnv(env) });
  }
  return env;
}
/// The Windows shell and its tests, here: natively on Windows (ARM64's on an ARM64 machine, where its tests run), with
/// cargo-xwin on a Mac.
function shellWin(t: Target, out: string) {
  const cross = osPlatform() === "darwin";
  if (!cross && host() !== t) throw new Error(`shell ${t} is built on a ${t} Windows machine (the prebuild workflow's), or cross on a Mac`);
  const triple = WIN_TRIPLE(t);
  // (x64's where they always were; ARM64's beside them, not over them)
  const target = cross ? join(BUILD(), t === "win32-x64" ? "target" : `target-${t}`) : targetDir(join(ROOT, "client/target"), t === "win32-x64" ? "shell" : `shell-${t}`);
  const env = { CARGO_TARGET_DIR: target, [`CARGO_TARGET_${triple.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`]: SHELL_WIN_RUSTFLAGS, ...(cross ? xwinEnv() : {}) };
  const xwin = (args: string[]) => (cross ? ["xwin", ...args] : args);
  const tests = shellTests(t);
  // the library and the tests' executables, from cargo's own account of what it built
  rustTarget(triple);
  const done = spawnSync("cargo", xwin(tests), { cwd: join(ROOT, "client"), env: rustEnv(env), encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "inherit"] });
  if (done.status !== 0) throw new Error(`cargo ${xwin(tests).join(" ")}: exit ${done.status}`);
  mkdirSync(join(out, "tests"));
  for (const line of done.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const m = JSON.parse(line);
    if (m.reason !== "compiler-artifact") continue;
    // the library (not its tests): the DLL, and its import library beside it
    const dll = (m.filenames as string[]).find((f) => basename(f) === "stillfail_shell.dll");
    if (!m.profile?.test && dll) for (const f of ["stillfail_shell.dll", "stillfail_shell.dll.lib"]) copyFileSync(join(dirname(dll), f), join(out, f));
    if (!m.profile?.test || !m.executable) continue;
    copyFileSync(m.executable, join(out, "tests", `${m.target.kind.includes("lib") ? "lib" : m.target.name}.exe`));
  }
  if (!existsSync(join(out, "stillfail_shell.dll"))) throw new Error("the shell's DLL was not built");
  if (readdirSync(join(out, "tests")).length === 0) throw new Error("the shell's tests were not built");
}
/// The Windows engine (client/hermes-host/engine) in Hermes's own CMake build (its libhermes, static, linked into the DLL),
/// linked to the shell by name (an import library made from the shell's C ABI, stillfail_shell.def: the shell itself
/// is not needed to build it). The checkout and the build stay in the part's target directory, so a change to the loop
/// alone compiles only it.
function engineWin(t: Target, out: string) {
  // natively on Windows (ARM64's on an ARM64 machine); on a Mac with clang-cl and xwin's SDK (cargo-xwin's), Hermes's
  // own tools built for the Mac
  const cross = osPlatform() === "darwin";
  if (!cross && host() !== t) throw new Error(`engine ${t} is built on a ${t} Windows machine (the prebuild workflow's), or cross on a Mac`);
  const x64 = t === "win32-x64";
  const work = cross ? join(BUILD(), x64 ? "hermes" : `hermes-${t}`) : targetDir(join(ROOT, "client/hermes-host/engine/target"), x64 ? "engine" : `engine-${t}`);
  const src = hermesSource(work, x64 ? null : ENGINE_MACHINE_ARM64);
  const build = join(work, "build");
  run("cmake", ["-S", src, "-B", build, ...(cross ? hermesCross(src, work, t) : x64 ? HERMES_CMAKE : HERMES_CMAKE_ARM64)]);
  run("cmake", ["--build", build, "--target", "stillfail_engine", ...(x64 ? ["hermesc"] : [])]);
  for (const f of ["stillfail_engine.dll", "stillfail_engine.lib"]) copyFileSync(join(build, "stillfail-engine", f), join(out, f));
  if (x64) copyFileSync(join(build, "bin", "hermesc.exe"), join(out, "hermesc.exe"));
}
/// Hermes's source at HERMES.tag in `work`/hermes (got once), with the engine's in it as one of its directories (it
/// links Hermes's own targets), put there afresh: its checkout. `machine`: its CMakeLists.txt's line said so in the copy
/// (ENGINE_MACHINE_ARM64), once exactly, or the build stops.
function hermesSource(work: string, machine: { from: string; to: string } | null = null): string {
  const src = join(work, "hermes");
  mkdirSync(work, { recursive: true });
  if (!existsSync(join(src, ".stillfail-tag")) || readFileSync(join(src, ".stillfail-tag"), "utf8") !== HERMES.tag) {
    rmSync(src, { recursive: true, force: true });
    // the tag's tarball, tried again on the way (a clone over a test Mac's TLS broke off, 2026-10-19)
    mkdirSync(src, { recursive: true });
    const tgz = join(work, "hermes.tar.gz");
    run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", "--retry-delay", "5", "-o", tgz, `https://github.com/facebook/hermes/archive/refs/tags/${HERMES.tag}.tar.gz`]);
    run(TAR, ["-xzf", tgz, "-C", src, "--strip-components=1"]);
    rmSync(tgz, { force: true });
    writeFileSync(join(src, "CMakeLists.txt"), readFileSync(join(src, "CMakeLists.txt"), "utf8") + "\nadd_subdirectory(stillfail-engine)\n");
    writeFileSync(join(src, ".stillfail-tag"), HERMES.tag);
  }
  rmSync(join(src, "stillfail-engine"), { recursive: true, force: true });
  mkdirSync(join(src, "stillfail-engine"));
  for (const e of readdirSync(join(ROOT, "client/hermes-host/engine"), { withFileTypes: true })) {
    if (e.isFile()) copyFileSync(join(ROOT, "client/hermes-host/engine", e.name), join(src, "stillfail-engine", e.name));
  }
  if (machine) {
    const lists = join(src, "stillfail-engine", "CMakeLists.txt");
    const text = readFileSync(lists, "utf8");
    if (text.split(machine.from).length !== 2) throw new Error(`client/hermes-host/engine/CMakeLists.txt: not one ${machine.from} to make ${machine.to}`);
    writeFileSync(lists, text.replace(machine.from, machine.to));
  }
  return src;
}
/// The Linux engine (client/hermes-host/engine), as Windows' is built on Windows: in Hermes's own CMake build, on a Linux machine
/// of the target's (the prebuild workflow's Ubuntu), its libhermes linked into libstillfail_engine.so; with that build's
/// hermesc, and the ICU libraries both link (ICU_LINUX: those the loader finds for the engine, as they are named).
function engineLinux(t: Target, out: string) {
  if (osPlatform() !== "linux" || host() !== t) throw new Error(`engine ${t} is built on a Linux ${t} machine (the prebuild workflow's)`);
  const work = targetDir(join(ROOT, "client/hermes-host/engine/target"), "engine");
  const src = hermesSource(work);
  const build = join(work, "build");
  run("cmake", ["-S", src, "-B", build, ...HERMES_LINUX_CMAKE]);
  run("cmake", ["--build", build, "--target", "stillfail_engine", "hermesc"]);
  const engine = join(build, "stillfail-engine", "libstillfail_engine.so");
  copyFileSync(engine, join(out, "libstillfail_engine.so"));
  copyFileSync(join(build, "bin", "hermesc"), join(out, "hermesc"));
  // (ldd's lines: `libicuuc.so.74 => /usr/lib/x86_64-linux-gnu/libicuuc.so.74 (0x…)`)
  const icu = new Map<string, string>();
  for (const line of execFileSync("ldd", [engine], { encoding: "utf8" }).split("\n")) {
    const m = /^\s*(libicu\S+)\s+=>\s+(\S+)/.exec(line);
    if (m) icu.set(m[1]!, m[2]!);
  }
  const names = [...icu.keys()].sort();
  if (names.join(" ") !== [...ICU_LINUX].sort().join(" ")) throw new Error(`the engine links ICU's ${names.join(", ") || "none"}, not ICU_LINUX's ${ICU_LINUX.join(", ")}`);
  for (const [name, path] of icu) copyFileSync(path, join(out, name));
}
/// How Android's engine is built (client/hermes-host/engine/android): the NDK's toolchain for arm64, its C++ runtime shared, a
/// release.
const ENGINE_ANDROID_CMAKE = ["-G", "Ninja", "-DANDROID_ABI=arm64-v8a", "-DANDROID_STL=c++_shared", "-DCMAKE_BUILD_TYPE=Release"];
/// Android's engine: hermes-android's AAR (HERMES.rn: Gradle's cache, else Maven Central) for libhermes.so and its
/// headers, the shell this target's, and the SDK's CMake with the NDK's toolchain; the NDK's libc++_shared.so beside.
function engineAndroid(out: string) {
  const sdk = androidHome();
  const ndk = join(sdk, "ndk", NDK);
  const work = join(BUILD(), "engine-android");
  mkdirSync(work, { recursive: true });
  const hermes = join(work, `hermes-android-${HERMES.rn}`);
  if (!existsSync(join(hermes, "jni/arm64-v8a/libhermes.so"))) {
    rmSync(hermes, { recursive: true, force: true });
    mkdirSync(hermes, { recursive: true });
    run("unzip", ["-q", "-o", hermesAar(work), "jni/arm64-v8a/libhermes.so", "prefab/modules/libhermes/include/*", "-d", hermes]);
  }
  const shell = join(ensure("shell", "android-arm64"), "libstillfail_shell.so");
  const cmakeDir = readdirSync(join(sdk, "cmake")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
  if (!cmakeDir) throw new Error(`no CMake in ${join(sdk, "cmake")}: install the SDK's cmake`);
  const bin = join(sdk, "cmake", cmakeDir, "bin");
  const build = join(work, "build");
  rmSync(build, { recursive: true, force: true });
  run(join(bin, "cmake"), ["-S", join(ROOT, "client/hermes-host/engine/android"), "-B", build, ...ENGINE_ANDROID_CMAKE,
    `-DCMAKE_MAKE_PROGRAM=${join(bin, "ninja")}`, `-DCMAKE_TOOLCHAIN_FILE=${join(ndk, "build/cmake/android.toolchain.cmake")}`,
    `-DANDROID_PLATFORM=android-${ANDROID_API}`, `-DHERMES_SO=${join(hermes, "jni/arm64-v8a/libhermes.so")}`,
    `-DHERMES_INCLUDE=${join(hermes, "prefab/modules/libhermes/include")}`, `-DSHELL_SO=${shell}`]);
  run(join(bin, "cmake"), ["--build", build]);
  for (const name of ["libstillfail_hermes.so", "libjsi.so"]) copyFileSync(join(build, name), join(out, name));
  const sysroot = join(ndk, "toolchains/llvm/prebuilt", osPlatform() === "darwin" ? "darwin-x86_64" : "linux-x86_64", "sysroot");
  copyFileSync(join(sysroot, "usr/lib/aarch64-linux-android/libc++_shared.so"), join(out, "libc++_shared.so"));
}
/// hermes-android's AAR at HERMES.rn: Gradle's cache where it has it, else downloaded once into `work`.
function hermesAar(work: string): string {
  const name = `hermes-android-${HERMES.rn}-release.aar`;
  const cache = join(homedir(), ".gradle/caches/modules-2/files-2.1/com.facebook.react/hermes-android", HERMES.rn);
  if (existsSync(cache)) {
    const found = findFile(cache, (p) => p.endsWith(`/${name}`));
    if (found) return found;
  }
  const aar = join(work, name);
  if (!existsSync(aar)) {
    run("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", "--retry-delay", "5", "-o", `${aar}.part`,
      `https://repo1.maven.org/maven2/com/facebook/react/hermes-android/${HERMES.rn}/${name}`]);
    renameSync(`${aar}.part`, aar);
  }
  return aar;
}
/// Hermes for Windows from a Mac: the hermesc it compiles its own JS with built for the Mac first (Hermes's cross build
/// imports it), then a CMake toolchain of clang-cl, lld-link and llvm-lib on xwin's SDK and CRT (the release CRT: xwin
/// has no debug one, so CMake's own test compiles are release builds too).
function hermesCross(src: string, work: string, t: Target = "win32-x64"): string[] {
  const env = xwinEnv();
  const sdk = join(env.XWIN_CACHE_DIR, "xwin");
  const triple = WIN_TRIPLE(t);
  const arch = t === "win32-x64" ? "x86_64" : "aarch64";
  if (!existsSync(join(sdk, "crt", "lib", arch))) run("cargo", ["xwin", "env", "--target", triple], { env: rustEnv(env), stdio: ["ignore", "ignore", process.stderr] });
  if (!existsSync(join(sdk, "crt", "lib", arch))) throw new Error(`no Windows SDK for ${arch} in ${sdk} (cargo-xwin's)`);
  const host = join(work, "hermesc-host");
  run("cmake", ["-S", src, "-B", host, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release", "-DHERMES_ENABLE_DEBUGGER=OFF", "-DHERMES_ENABLE_TEST_SUITE=OFF"]);
  run("cmake", ["--build", host, "--target", "hermesc"]);
  const inc = ["crt/include", "sdk/include/ucrt", "sdk/include/um", "sdk/include/shared"].map((d) => `/imsvc${join(sdk, d)}`).join(" ");
  const libs = [`crt/lib/${arch}`, `sdk/lib/um/${arch}`, `sdk/lib/ucrt/${arch}`].map((d) => `/libpath:${join(sdk, d)}`).join(" ");
  const toolchain = join(work, "clang-cl-windows.cmake");
  writeFileSync(toolchain, [
    "set(CMAKE_SYSTEM_NAME Windows)",
    `set(CMAKE_SYSTEM_PROCESSOR ${t === "win32-x64" ? "AMD64" : "ARM64"})`,
    `set(CMAKE_C_COMPILER ${LLVM}/clang-cl)`,
    `set(CMAKE_CXX_COMPILER ${LLVM}/clang-cl)`,
    `set(CMAKE_LINKER ${existsSync(join(LLVM, "lld-link")) ? join(LLVM, "lld-link") : "/opt/homebrew/bin/lld-link"})`,
    `set(CMAKE_AR ${LLVM}/llvm-lib)`,
    `set(CMAKE_RC_COMPILER ${LLVM}/llvm-rc)`,
    `set(CMAKE_MT ${LLVM}/llvm-mt)`,
    `set(CMAKE_C_FLAGS_INIT "--target=${triple} ${inc}")`,
    `set(CMAKE_CXX_FLAGS_INIT "--target=${triple} ${inc}")`,
    ...["EXE", "SHARED", "MODULE"].map((k) => `set(CMAKE_${k}_LINKER_FLAGS_INIT "${libs} /manifest:no")`),
    "set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)",
    "set(CMAKE_TRY_COMPILE_CONFIGURATION Release)",
    "set(CMAKE_MSVC_RUNTIME_LIBRARY MultiThreaded)",
    "set(CMAKE_POLICY_DEFAULT_CMP0091 NEW)",
    "",
  ].join("\n"));
  return ["-G", "Ninja", `-DCMAKE_TOOLCHAIN_FILE=${toolchain}`, "-DCMAKE_BUILD_TYPE=Release", "-DHERMES_ENABLE_DEBUGGER=OFF", "-DHERMES_ENABLE_TEST_SUITE=OFF", `-DIMPORT_HERMESC=${join(host, "ImportHermesc.cmake")}`];
}
const P = (name: string): Part => PARTS[name] ?? fail(`no such part: ${name} (${Object.keys(PARTS).join(", ")})`);
const inputsFor = (p: Part, t: Target): string[] => (typeof p.inputs === "function" ? p.inputs(t) : p.inputs ?? []);
/// Built only on Windows (msvc).
const onWindows = (part: string, t: Target): boolean => WIN(t) && P(part).msvc === true;
/// Built only on Linux, a machine of the target's (msvc's Linux targets: the prebuild workflow's Ubuntu): never by the
/// Mac's natives job nor Windows'.
const onLinux = (part: string, t: Target): boolean => LINUX(t) && P(part).msvc === true;
/// This machine's when the part is built for it, else the part's first target (Android's shell and engine on a Mac).
const defaultTarget = (part: string): Target => {
  const { targets } = P(part);
  let here: Target | null = null;
  try { here = host(); } catch {}
  return here && targets.includes(here) ? here : targets[0]!;
};

// ── keys ──

function git(args: string[], input?: string, cwd = ROOT): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", input, maxBuffer: 64 << 20 });
}
/// Each input file and its content's git hash: as committed or staged, and as it is in the worktree when it differs
/// there (an edit not yet committed is another key), new files not ignored included. A command that asks of many parts
/// (`useTree`) reads them off one listing of the whole checkout (`tree`), not two git processes a part and target:
/// `missing --linux` and `--mac` asked git 75 times and took 20-40 s of plan's natives step (main 44674271258,
/// 2026-11-20). A pathspec that listing cannot answer exactly (`pathspec`) is still git's, as is all of a command of one
/// part: listing the whole checkout, its build directories walked for new files, took `key` 16 s and `path` 14 s beside
/// the iOS app's moonc (45386683892, 2026-11-24).
function inputs(paths: string[]): [string, string][] {
  if (paths.length === 0) return [];
  if (!useTree) return inputsByGit(paths);
  checkout ??= tree(ROOT);
  return inputsIn(checkout, paths) ?? inputsByGit(paths);
}
/// What git lists of the checkout, once a process, and the worktree's hashes of its changed files as they are asked
/// for. Dropped after a build (`buildHere`), which may write into the checkout.
export type Tree = { root: string; staged: [string, string][]; dirty: string[]; hashes: Map<string, string> };
let checkout: Tree | null = null;
/// Whether this process reads its parts' inputs off that listing: main's, for the commands of many parts.
let useTree = false;
export function tree(root: string): Tree {
  const staged: [string, string][] = [];
  for (const line of git(["ls-files", "-s", "-z"], undefined, root).split("\0")) {
    if (!line) continue;
    const [meta, path] = line.split("\t");
    staged.push([path!, meta!.split(" ")[1]!]);
  }
  const dirty = git(["ls-files", "-m", "-o", "--exclude-standard", "-z"], undefined, root).split("\0").filter(Boolean);
  return { root, staged, dirty, hashes: new Map() };
}
/// inputs() from a listing; null where a pathspec is not one `pathspec` answers as git does.
export function inputsIn(t: Tree, paths: string[]): [string, string][] | null {
  if (paths.length === 0) return [];
  const match = pathspec(paths);
  if (!match) return null;
  const files = new Map<string, string>();
  for (const [path, hash] of t.staged) if (match(path)) files.set(path, hash);
  const dirty = t.dirty.filter(match);
  const present = [...new Set(dirty)].filter((p) => existsSync(join(t.root, p)) && statSync(join(t.root, p)).isFile());
  for (const p of dirty) if (!present.includes(p)) files.delete(p);
  const unhashed = present.filter((p) => !t.hashes.has(p));
  if (unhashed.length > 0) {
    const hashes = git(["hash-object", "--stdin-paths"], unhashed.join("\n") + "\n", t.root).trim().split("\n");
    unhashed.forEach((p, i) => t.hashes.set(p, hashes[i]!));
  }
  for (const p of present) files.set(p, t.hashes.get(p)!);
  return settle(files);
}
/// inputs() asked of git with the pathspecs themselves: two processes a call.
export function inputsByGit(paths: string[], root = ROOT): [string, string][] {
  if (paths.length === 0) return [];
  const files = new Map<string, string>();
  for (const line of git(["ls-files", "-s", "-z", "--", ...paths], undefined, root).split("\0")) {
    if (!line) continue;
    const [meta, path] = line.split("\t");
    files.set(path!, meta!.split(" ")[1]!);
  }
  const dirty = git(["ls-files", "-m", "-o", "--exclude-standard", "-z", "--", ...paths], undefined, root).split("\0").filter(Boolean);
  const present = [...new Set(dirty)].filter((p) => existsSync(join(root, p)) && statSync(join(root, p)).isFile());
  for (const p of dirty) if (!present.includes(p)) files.delete(p);
  if (present.length > 0) {
    const hashes = git(["hash-object", "--stdin-paths"], present.join("\n") + "\n", root).trim().split("\n");
    present.forEach((p, i) => files.set(p, hashes[i]!));
  }
  return settle(files);
}
function settle(files: Map<string, string>): [string, string][] {
  // A crate's tests, benches and examples are not in what it builds: changed, it is the same part (a test-only change
  // built the launcher and runner again for three platforms on 2026-10-04).
  for (const p of [...files.keys()]) if (/(^|\/)(tests|benches|examples)\//.test(p)) files.delete(p);
  return [...files].sort(([a], [b]) => (a < b ? -1 : 1));
}
/// Whether a file is in the pathspecs as `git ls-files -- <paths>` takes them, for the two kinds the parts use: a file
/// or a directory named as it is, and `:(exclude,glob)` with `*`, `?` and `**/` (git's wildmatch with WM_PATHNAME).
/// Anything else (other magic, a wildcard in a plain path, `.`, `./`, a trailing slash, a class): null, for git.
export function pathspec(paths: string[]): ((file: string) => boolean) | null {
  const named: string[] = [], excluded: RegExp[] = [];
  for (const p of paths) {
    if (p.startsWith(":(exclude,glob)")) {
      const re = globRe(p.slice(":(exclude,glob)".length));
      if (!re) return null;
      excluded.push(re);
    } else if (!p || p.startsWith(":") || /[*?[\\]/.test(p) || p.endsWith("/") || p.startsWith("/")
      || p.split("/").some((s) => s === "" || s === "." || s === "..")) {
      return null;
    } else named.push(p);
  }
  if (named.length === 0) return null;
  return (file) => named.some((p) => file === p || file.startsWith(p + "/")) && !excluded.some((re) => re.test(file));
}
function globRe(glob: string): RegExp | null {
  if (!glob || /[[\\]/.test(glob) || glob.startsWith(":")) return null;
  let re = "";
  for (let i = 0; i < glob.length;) {
    if (glob.startsWith("**/", i) && (i === 0 || glob[i - 1] === "/")) { re += "(?:.*/)?"; i += 3; }
    else if (glob.startsWith("**", i) && i + 2 === glob.length && i > 0 && glob[i - 1] === "/") { re += ".*"; i += 2; }
    else if (glob.startsWith("**", i)) return null;
    else if (glob[i] === "*") { re += "[^/]*"; i++; }
    else if (glob[i] === "?") { re += "[^/]"; i++; }
    else { re += glob[i]!.replace(/[.+^${}()|\\/]/g, "\\$&"); i++; }
  }
  return new RegExp(`^${re}$`);
}
export function key(part: string, target: Target, of: (paths: string[]) => [string, string][] = inputs): string {
  const p = P(part);
  // (Windows on ARM64's station parts, cargo-zigbuild's and pionc's from Linux, have it too; its MSVC parts and the
  // prebuilt ghostty-vt, built elsewhere, never had it in their keys)
  const zig = target.startsWith("linux") || (target === "win32-x64" && !onWindows(part, target)) || (target === "win32-arm64" && !onWindows(part, target) && !p.prebuilt) ? (p.zig ?? ZIG) : undefined;
  const what = { part, target, toolchain: p.rust === false ? undefined : TOOLCHAIN, zig, recipe: p.recipe(target), files: p.files(target), inputs: of(inputsFor(p, target)) };
  return createHash("sha256").update(JSON.stringify(what)).digest("hex").slice(0, 24);
}
const asset = (part: string, target: Target, k: string) => `${part}-${target}-${k}.tar.gz`;

// ── the cache ──

const CACHE = process.env.STILLFAIL_NATIVE_CACHE ||
  (osPlatform() === "darwin" ? join(homedir(), "Library/Caches/stillfail-native")
    : osPlatform() === "win32" ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData/Local"), "stillfail-native")
    : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "stillfail-native"));
const cached = (part: string, target: Target, k: string) => join(CACHE, part, `${target}-${k}`);
const log = (msg: string) => process.stderr.write(`native: ${msg}\n`);

// A path handed to a caller may be used after native.ts exits. On the CI Mac, CI sets a budget and versions not
// requested for six hours are evicted first (the renderer jobs time out after five minutes; trimCache says what goes
// after them). A day's grace let hundreds of renderer versions fill the disk. Older caches without a usage record are first marked now, so jobs started before
// tracking was introduced get the same grace period. Records live outside artifacts: they must not become part of
// published archives.
const accessRecord = (dir: string) => join(CACHE, ".access", basename(dirname(dir)), basename(dir));
function noteUse(dir: string) {
  const record = accessRecord(dir);
  try {
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "");
  } catch { /* A read-only cache can still be used. */ }
}
const cacheBudget = () => {
  const bytes = Number(process.env.STILLFAIL_NATIVE_CACHE_MAX_BYTES);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
};
// Without a budget (a person's machine, a station whose agents build), what a new version was built or downloaded into
// is trimmed to this after it: unbounded, a Mac whose agents built every commit held 398 reader versions, 51 GiB, its
// disk down to 34 GiB free (2026-11-20). Only then, so a cache hit walks nothing.
const LOCAL_BUDGET_BYTES = 10 * 1024 ** 3;

/// One process at a time gets or builds a key on this machine (the others wait for it): a directory made atomically,
/// holding the pid, taken over when that process is gone.
function acquire(dir: string): () => void {
  const lock = `${dir}.lock`;
  mkdirSync(dirname(lock), { recursive: true });
  let said = false;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      return () => rmSync(lock, { recursive: true, force: true });
    } catch {
      let pid = 0;
      try { pid = Number(readFileSync(join(lock, "pid"), "utf8")); } catch {}
      let alive = pid > 0;
      if (alive) try { process.kill(pid, 0); } catch { alive = false; }
      // A lock just made has no pid yet (one that stays without for a minute was left by a crash); one whose holder
      // is gone is taken.
      let old = false;
      try { old = !pid && Date.now() - statSync(lock).mtimeMs > 60_000; } catch {}
      if ((!alive && pid > 0) || old) { rmSync(lock, { recursive: true, force: true }); continue; }
      if (!said) { log(`waiting for another process (${pid || "?"}) getting ${basename(dir)}`); said = true; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

// Never wait on a particular artifact while pruning: another build may hold it while requesting a second one.
function tryAcquire(dir: string): (() => void) | null {
  const lock = `${dir}.lock`;
  let made = false;
  try {
    mkdirSync(lock);
    made = true;
    writeFileSync(join(lock, "pid"), String(process.pid));
    return () => rmSync(lock, { recursive: true, force: true });
  } catch {
    if (made) rmSync(lock, { recursive: true, force: true });
    return null;
  }
}

function allocated(dir: string): number {
  const s = lstatSync(dir);
  if (!s.isDirectory()) return s.blocks * 512;
  return s.blocks * 512 + readdirSync(dir).reduce((n, name) => n + allocated(join(dir, name)), 0);
}

// Over the budget after that, versions unused for a quarter of an hour go too, oldest first: a burst of merges makes
// a renderer version per commit, and versions all used within six hours held 7-10 GiB with the budget at 5 (Mini1's
// ENOSPC, 44253499545, 2026-11-18). A quarter of an hour is three jobs' five minutes: no running job still holds one.
const COLD_MS = 6 * 60 * 60 * 1000, OVER_BUDGET_MS = 15 * 60 * 1000;
function trimCache(limit: number) {
  // Serialize the accounting, so concurrent jobs do not each remove enough versions to reach the budget.
  const release = acquire(join(CACHE, ".prune"));
  try {
    const entries: { dir: string; slot: string; publishable: boolean; bytes: number; used: number }[] = [];
    for (const [part, spec] of Object.entries(PARTS)) {
      const parent = join(CACHE, part);
      if (!existsSync(parent)) continue;
      const publishedTargets = spec.publish ?? spec.targets;
      for (const e of readdirSync(parent, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const target = spec.targets.find((t) => new RegExp(`^${t}-[0-9a-f]{24}$`).test(e.name));
        if (!target) continue;
        const dir = join(parent, e.name), record = accessRecord(dir);
        try {
          if (!existsSync(record)) {
            const unlock = tryAcquire(dir);
            if (unlock) try { if (!existsSync(record) && existsSync(dir)) noteUse(dir); } finally { unlock(); }
          }
          // A locked or unwritable legacy entry has no trustworthy last-use time and is never evicted.
          const used = existsSync(record) ? statSync(record).mtimeMs : Date.now();
          entries.push({ dir, slot: `${part}/${target}`, publishable: publishedTargets.includes(target), used, bytes: allocated(dir) });
        } catch { /* A concurrent build may have replaced this entry. */ }
      }
    }
    let total = entries.reduce((n, e) => n + e.bytes, 0);
    // Keep the most recently used copy of each (part, target) slot until all evictable superseded versions are gone:
    // otherwise a burst of station-pion/reader versions evicts a slot's sole cached copy (e.g. local-only `mesh-relay`,
    // used every 4 h by `side-mac`, which takes 4-6 min to rebuild from scratch).
    const newestBySlot = new Map<string, { dir: string; used: number }>();
    for (const e of entries) {
      const prev = newestBySlot.get(e.slot);
      if (!prev || e.used > prev.used || (e.used === prev.used && e.dir > prev.dir)) {
        newestBySlot.set(e.slot, { dir: e.dir, used: e.used });
      }
    }
    const isLatest = (e: { dir: string; slot: string }) => newestBySlot.get(e.slot)?.dir === e.dir;
    entries.sort((a, b) => a.used - b.used);
    const now = Date.now();
    const gone = new Set<string>();
    const passes: { cutoff: number; match: (e: (typeof entries)[number]) => boolean }[] = [
      { cutoff: now - COLD_MS, match: (e) => !isLatest(e) },
      { cutoff: now - OVER_BUDGET_MS, match: (e) => !isLatest(e) },
      { cutoff: now - COLD_MS, match: (e) => isLatest(e) && e.publishable },
      { cutoff: now - OVER_BUDGET_MS, match: (e) => isLatest(e) && e.publishable },
      { cutoff: now - COLD_MS, match: (e) => isLatest(e) && !e.publishable },
      { cutoff: now - OVER_BUDGET_MS, match: (e) => isLatest(e) && !e.publishable },
    ];
    for (const { cutoff, match } of passes) {
      for (const e of entries) {
        if (total <= limit) return;
        if (e.used >= cutoff || gone.has(e.dir) || !match(e)) continue;
        const unlock = tryAcquire(e.dir);
        if (!unlock) continue;
        try {
          // A caller may have requested it since the accounting pass.
          const record = accessRecord(e.dir);
          if (!existsSync(record) || statSync(record).mtimeMs >= cutoff) continue;
          rmSync(e.dir, { recursive: true, force: true });
          rmSync(record, { force: true });
          total -= e.bytes;
          gone.add(e.dir);
          log(`removed ${now - e.used > COLD_MS ? "cold" : "over-budget"} cache ${basename(dirname(e.dir))}/${basename(e.dir)}`);
        } finally { unlock(); }
      }
    }
  } finally { release(); }
}

/// Puts a finished directory in place of `final` (a rename: whoever looks sees all of it or nothing).
function install(tmp: string, final: string, manifest: object) {
  writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  rmSync(final, { recursive: true, force: true });
  renameSync(tmp, final);
}
function fresh(part: string): string {
  const parent = join(CACHE, part);
  mkdirSync(parent, { recursive: true });
  // What a process killed while getting one left.
  for (const name of readdirSync(parent)) {
    const pid = Number(name.match(/^\.tmp-(\d+)-/)?.[1] ?? 0);
    if (!pid || pid === process.pid) continue;
    try { process.kill(pid, 0); } catch { rmSync(join(parent, name), { recursive: true, force: true }); }
  }
  const dir = join(parent, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir);
  return dir;
}
const complete = (dir: string, part: string, target: Target) =>
  existsSync(join(dir, "manifest.json")) && P(part).files(target).every((f) => existsSync(join(dir, f)));

function unpack(tgz: string, part: string, target: Target, k: string, from: string): string {
  const tmp = fresh(part);
  try {
    run(TAR, ["-xzf", tgz, "-C", tmp]);
    if (!P(part).files(target).every((f) => existsSync(join(tmp, f)))) throw new Error(`${basename(tgz)} lacks ${P(part).files(target).join(", ")}`);
    const manifest = existsSync(join(tmp, "manifest.json")) ? JSON.parse(readFileSync(join(tmp, "manifest.json"), "utf8")) : {};
    for (const [field, expected] of Object.entries({ part, target, key: k })) {
      if (manifest[field] !== undefined && manifest[field] !== expected) {
        throw new Error(`${basename(tgz)} has a different ${field} in its manifest`);
      }
    }
    const final = cached(part, target, k);
    install(tmp, final, { ...manifest, part, target, key: k, from });
    return final;
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

/// How long a download may go with nothing coming (no connection, no answer, no byte) before it is given up on and the
/// next place asked (retried later only if every fallback misses). The CI Macs' route to the store stalls now and then, and a stall waited out to the download's
/// 300 s cut the stable release's jobs at their limit (43458373814, 43460534865, 2026-11-13: four stalls of 177-303 s
/// in one night, the same part from GitHub's release in 4 s); a part sent at all comes far faster than this.
const positiveEnv = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const STALLED_MS = positiveEnv("STILLFAIL_NATIVE_STALLED_MS", 15_000);
/// A download still coming slower than this after SLOW_AFTER_MS (overall or over the latest SLOW_AFTER_MS window) is
/// given up on as a stall is, and the next place asked. The CI Mac's direct route to the store (STILLFAIL_DIRECT_DNS)
/// trickled for 300 s and broke off, part after part, while the usual route sent the same part in 20 s (mini1, Publish
/// stable 43616763857, 2026-11-15), and a degraded 272 KB/s R2 stream spent 118.5 s on a 32.3 MB shell archive inside a
/// 180 s Pion job (build-win32-x64 46922116791, 2026-12-02); every part is at most tens of MB.
const SLOW_AFTER_MS = positiveEnv("STILLFAIL_NATIVE_SLOW_AFTER_MS", 15_000);
const SLOWEST_BYTES_PER_S = positiveEnv("STILLFAIL_NATIVE_SLOWEST_BYTES_PER_S", 500_000);
/// A download given up on as stalled or too slow (STALLED_MS, SLOWEST_BYTES_PER_S): the next place is asked first, and
/// stalled places are retried only if every fallback misses.
class Stalled extends Error {}
const stalledOut = (e: unknown) => e instanceof Stalled || (e as Error | undefined)?.name === "TimeoutError";
/// A place that answered 5xx or 429, or whose connection or stream broke off (not a stall), is asked again, ATTEMPTS
/// times in all, RETRY_MS × the tries so far between: a gateway's one 504 said a part was not prebuilt, the release's
/// download and then its API each asked once (preview's ios, main eb3f3a3a, 43992166607, 2026-11-17: 504, then 403
/// without GH_TOKEN). A 404 is an answer: never asked again.
const ATTEMPTS = 3;
const RETRY_MS = Number(process.env.STILLFAIL_NATIVE_RETRY_MS ?? 2_000);
const passing = (status: number) => status >= 500 || status === 429;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)); // timer: a retry after a failure, with a backoff

function startDownloadWatch(minRate: number = SLOWEST_BYTES_PER_S) {
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(new Stalled(`nothing came for ${STALLED_MS / 1000} s`)), STALLED_MS);
  };
  moved();
  const begun = Date.now();
  let got = 0;
  const samples: [number, number][] = [[begun, 0]];
  const checkMs = Math.min(1_000, Math.max(20, Math.floor(SLOW_AFTER_MS / 4)));
  const slow = minRate > 0 ? setInterval(() => { // timer: a deadline, the download's rate looked at
    const now = Date.now();
    const ms = now - begun;
    if (ms >= SLOW_AFTER_MS && got / (ms / 1000) < minRate) {
      stalled.abort(new Stalled(`${(got / 1e6).toFixed(1)} MB in ${(ms / 1000).toFixed(0)} s`));
      return;
    }
    samples.push([now, got]);
    while (samples.length > 2) {
      const next = samples[1];
      if (!next || now - next[0] < SLOW_AFTER_MS) break;
      samples.shift();
    }
    const head = samples[0];
    if (head) {
      const span = now - head[0];
      if (span >= SLOW_AFTER_MS && (got - head[1]) / (span / 1000) < minRate) {
        stalled.abort(new Stalled(`${((got - head[1]) / 1e6).toFixed(1)} MB in last ${(span / 1000).toFixed(0)} s`));
      }
    }
  }, checkMs) : undefined;
  return {
    signal: AbortSignal.any([stalled.signal, AbortSignal.timeout(300_000)]),
    moved,
    add(n: number) { got += n; moved(); },
    stop() { clearTimeout(timer); if (slow !== undefined) clearInterval(slow); },
  };
}

async function fetchWatchedBytes(getResponse: (signal: AbortSignal) => Promise<Response>): Promise<{ response: Response; bytes: Buffer | null }> {
  const watch = startDownloadWatch();
  try {
    const response = await getResponse(watch.signal);
    watch.moved();
    if (!response.ok) return { response, bytes: null };
    const chunks: Uint8Array[] = [];
    if (response.body) {
      const reader = response.body.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        chunks.push(next.value);
        watch.add(next.value.length);
      }
    }
    return { response, bytes: Buffer.concat(chunks) };
  } finally { watch.stop(); }
}

// The browser download endpoint can fail while GitHub's release API and the asset itself are still available. Only
// try this after that endpoint fails, so an unpublished part does not spend an API request on every build.
async function releaseThroughApi(name: string): Promise<{ bytes: Buffer; url: string } | null> {
  for (let n = 1; ; n++) {
    const got = await releaseThroughApiOnce(name);
    if (got !== "again") return got;
    if (n >= ATTEMPTS) return null;
    await pause(RETRY_MS * n);
  }
}
/// One try of it: "again" where what failed may pass (5xx, 429, a connection or a stream broken off).
async function releaseThroughApiOnce(name: string): Promise<{ bytes: Buffer; url: string } | null | "again"> {
  const [owner, repo, extra] = REPO.split("/");
  if (!owner || !repo || extra !== undefined) return null;
  const root = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const api = async (url: string, accept: string, signal: AbortSignal): Promise<Response> => {
    const get = (authenticated: boolean) => fetch(url, {
      headers: { accept, ...(authenticated && token ? { authorization: `Bearer ${token}` } : {}) },
      // Keep the token at api.github.com; an asset redirect goes to a separate, signed download URL.
      redirect: "manual", signal,
    });
    const r = await get(Boolean(token));
    return token && (r.status === 401 || r.status === 403) ? get(false) : r;
  };
  try {
    const found = await api(`${root}/tags/${encodeURIComponent(RELEASE)}`, "application/vnd.github+json", AbortSignal.timeout(30_000));
    if (!found.ok) {
      log(`release API answered ${found.status}`);
      await found.body?.cancel().catch(() => {});
      return passing(found.status) ? "again" : null;
    }
    const release = await found.json() as { id?: unknown; assets?: { name?: unknown; id?: unknown; digest?: unknown }[] };
    let asset = Array.isArray(release.assets) ? release.assets.find((a) => a.name === name) : undefined;
    // GET /releases/tags/<tag> truncates its inline assets array well below GitHub's 1000-asset limit (829/1000 on
    // 2026-11-27); fall back to the paginated release assets endpoint when not found inline.
    if (!asset && typeof release.id === "number" && Number.isSafeInteger(release.id) && release.id > 0) {
      const apiOrigin = new URL(root).origin;
      let nextUrl: string | null = `${root}/${release.id}/assets?per_page=100`;
      while (nextUrl && !asset) {
        const page = await api(nextUrl, "application/vnd.github+json", AbortSignal.timeout(30_000));
        if (!page.ok) {
          log(`release assets API answered ${page.status}`);
          await page.body?.cancel().catch(() => {});
          return passing(page.status) ? "again" : null;
        }
        const items = await page.json() as { name?: unknown; id?: unknown; digest?: unknown }[];
        if (Array.isArray(items)) asset = items.find((a) => a.name === name);
        nextUrl = nextPageUrl(page.headers.get("link"), apiOrigin);
      }
    }
    if (!asset || typeof asset.id !== "number" || !Number.isSafeInteger(asset.id) || asset.id <= 0) return null;
    const url = `${root}/assets/${asset.id}`;
    const initial = await api(url, "application/octet-stream", AbortSignal.timeout(STALLED_MS));
    let response: Response;
    let bytes: Buffer | null;
    if ([301, 302, 303, 307, 308].includes(initial.status)) {
      const location = initial.headers.get("location");
      await initial.body?.cancel().catch(() => {});
      if (location === null) return null;
      const destination = new URL(location, url);
      // (https: only, as the API's own is; http: only for the test's server)
      if (destination.protocol !== new URL(root).protocol) return null;
      ({ response, bytes } = await fetchWatchedBytes((signal) =>
        fetch(destination, { headers: { accept: "application/octet-stream" }, redirect: "follow", signal })));
    } else if (!initial.ok) {
      log(`release asset API answered ${initial.status}`);
      await initial.body?.cancel().catch(() => {});
      return passing(initial.status) ? "again" : null;
    } else {
      ({ response, bytes } = await fetchWatchedBytes(async () => initial));
    }
    if (!response.ok || !bytes) { log(`release asset API answered ${response.status}`); return passing(response.status) ? "again" : null; }
    // Some GitHub API versions answer metadata rather than bytes when they cannot serve the asset.
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) { log("release asset API did not give a gzip archive"); return null; }
    if (typeof asset.digest === "string" && asset.digest.startsWith("sha256:") &&
        asset.digest !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`) {
      log("release asset API gave bytes with a different digest");
      return null;
    }
    return { bytes, url };
  } catch (e) {
    log(`release API could not give ${name} (${(e as Error).message})`);
    return stalledOut(e) ? null : "again";
  }
}

async function download(part: string, target: Target, k: string): Promise<string | null> {
  const name = asset(part, target, k);
  const inbox = process.env.STILLFAIL_NATIVE_INBOX;
  if (inbox && existsSync(join(inbox, name))) {
    log(`${part} ${target} ${k}: from ${inbox}`);
    return unpack(join(inbox, name), part, target, k, "inbox");
  }
  // a prebuilt one's store, then the release CI publishes to
  const started = Date.now();
  let url = "";
  let bytes: Buffer | null = null;
  // (set from inside each try, below)
  const release = { failed: false, notFound: false };
  const releaseUrl = `${GITHUB}/${REPO}/releases/download/${RELEASE}/${name}`;
  // (each place in turn: one that answers and then breaks off is said so, and the next one asked: a body cut short
  // failed the whole job with only the socket's error, 39431384793)
  // (the store by the direct route where the CI Mac has one, then by the usual route, then the release)
  const places: [string, boolean][] = [[`${STORE}/${name}`, true]];
  if (process.env.STILLFAIL_DIRECT_DNS) places.push([`${STORE}/${name}`, false]);
  places.push([releaseUrl, false]);
  // One try of a place: its bytes, "next" (a hard 4xx answer: the next place asked), "stalled" (timed out or too slow:
  // the next place asked first, then retried if every fallback misses), or "again" (5xx, 429, a connection or a stream
  // broken off: this place asked again, ATTEMPTS in all).
  const once = async (at: string, direct: boolean, minRate: number = SLOWEST_BYTES_PER_S): Promise<Buffer | "next" | "again" | "stalled"> => {
    let answered = false;
    // (given up on once nothing came for STALLED_MS, the connection's or a byte's, or once it still comes slower than
    // minRate after SLOW_AFTER_MS, and the next place asked)
    const watch = startDownloadWatch(minRate);
    try {
      const r = direct ? await fetchNative(at, { redirect: "follow", signal: watch.signal }) : await fetch(at, { redirect: "follow", signal: watch.signal });
      watch.moved();
      if (!r.ok) {
        if (at === releaseUrl) {
          if (r.status === 404) release.notFound = true;
          else release.failed = true;
        }
        if (r.status !== 404) log(`${part} ${target}: ${at} answered ${r.status}`);
        await r.body?.cancel().catch(() => {});
        return passing(r.status) ? "again" : "next";
      }
      answered = true;
      const chunks: Uint8Array[] = [];
      if (r.body) {
        const reader = r.body.getReader();
        for (let next = await reader.read(); !next.done; next = await reader.read()) { chunks.push(next.value); watch.add(next.value.length); }
      }
      return Buffer.concat(chunks);
    } catch (e) {
      if (at === releaseUrl) release.failed = true;
      const cause = (e as Error & { cause?: Error }).cause?.message;
      log(`${part} ${target}: ${answered ? `${at} broke off while sending it` : `could not reach ${new URL(at).host}`} (${(e as Error).message}${cause ? `: ${cause}` : ""})`);
      return stalledOut(e) ? "stalled" : "again";
    } finally { watch.stop(); }
  };
  const stalledPlaces: [string, boolean, number][] = [];
  places: for (const [at, direct] of places) {
    for (let n = 1; ; n++) {
      const tried = await once(at, direct);
      if (Buffer.isBuffer(tried)) { bytes = tried; url = at; break places; }
      if (tried === "stalled") { stalledPlaces.push([at, direct, n]); break; }
      if (tried === "next" || n >= ATTEMPTS) break;
      await pause(RETRY_MS * n);
    }
  }
  // A 404 there is asked of the API too in CI's consumer jobs (STILLFAIL_NATIVE_INBOX, set by .github/actions/natives):
  // the download endpoint's edge kept answering 404 for a part 47 s after the natives job had published it, while the
  // API had it (check-station 44892476775); elsewhere a 404 spends no API request.
  if (!bytes && (release.failed || (release.notFound && Boolean(process.env.STILLFAIL_NATIVE_INBOX)))) {
    const fromApi = await releaseThroughApi(name);
    if (fromApi !== null) { bytes = fromApi.bytes; url = fromApi.url; }
  }
  // If every fallback missed (e.g. Mac natives live only in the store and the GitHub release answers 404), retry any
  // place that stalled on the first pass up to ATTEMPTS tries in all rather than declaring the part unbuilt after one
  // transient stall (station-host-macos 46858444575). Prefer non-direct routes before STILLFAIL_DIRECT_DNS, and relax
  // the slow-rate cutoff (minRate = 0, keeping STALLED_MS zero-byte detection) so a slow store-only route finishes.
  if (!bytes && stalledPlaces.length > 0) {
    const ordered = [...stalledPlaces.filter(([, d]) => !d), ...stalledPlaces.filter(([, d]) => d)];
    retryStalled: for (const [at, direct, used] of ordered) {
      for (let n = used + 1; n <= ATTEMPTS; n++) {
        await pause(RETRY_MS * (n - 1));
        const tried = await once(at, direct, 0);
        if (Buffer.isBuffer(tried)) { bytes = tried; url = at; break retryStalled; }
        if (tried === "next") break;
      }
    }
  }
  if (!bytes) return null;
  const tgz = join(tmpdir(), `${name}.${process.pid}`);
  writeFileSync(tgz, bytes);
  try {
    const dir = unpack(tgz, part, target, k, url);
    log(`${part} ${target} ${k}: downloaded (${(bytes.length / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return dir;
  } finally { rmSync(tgz, { force: true }); }
}

function buildHere(part: string, target: Target, k: string): string {
  const started = Date.now();
  if (onWindows(part, target) && !["win32", "darwin"].includes(osPlatform())) throw new Error(`${part} ${target} ${k} is not prebuilt: Windows builds it, or a Mac cross-builds it (node scripts/native.ts prebuild ${part}:${target})`);
  if (onLinux(part, target) && osPlatform() !== "linux") throw new Error(`${part} ${target} ${k} is not prebuilt: a Linux ${target} machine builds it (the prebuild workflow, gh workflow run prebuild.yml -R ${REPO} --ref <branch>)`);
  log(`${part} ${target} ${k}: not prebuilt; building it here${P(part).inputs && P(part).rust !== false ? " (cargo)" : ""}…`);
  const tmp = fresh(part);
  try {
    P(part).build(target, tmp);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    checkout = null;
  }
  const final = cached(part, target, k);
  install(tmp, final, { part, target, key: k, from: "built", host: hostname(), builtAt: new Date().toISOString(), toolchain: TOOLCHAIN, commit: git(["rev-parse", "HEAD"]).trim() });
  log(`${part} ${target} ${k}: built in ${((Date.now() - started) / 1000).toFixed(0)} s`);
  return final;
}

/// The part's directory in the cache: there already, downloaded, or built ("prebuild": the prebuild command's, the one
/// that builds a prebuilt part on CI).
async function getKey(part: string, target: Target, k: string, mode: "any" | "fetch" | "build" | "prebuild" = "any"): Promise<string> {
  const dir = cached(part, target, k);
  const budget = cacheBudget();
  if (!budget && mode !== "build" && complete(dir, part, target)) { noteUse(dir); return dir; }
  const policy = process.env.STILLFAIL_NATIVE ?? "";
  let made = false;
  const result = await lockedAsync(dir, async () => {
    if (mode !== "build" && complete(dir, part, target)) { noteUse(dir); return dir; }
    made = true;
    // Room before a download or a build writes tens of MB: on a disk near full the write failed (ENOSPC) before the
    // trim after it was reached (44253499545, 2026-11-18).
    if (budget) try { trimCache(budget); } catch (e) { log(`could not trim the cache: ${(e as Error).message}`); }
    if (mode !== "build" && policy !== "build" && policy !== "offline") {
      const got = await download(part, target, k);
      if (got) { noteUse(got); return got; }
    }
    // What is prebuilt (`msvc`) CI builds only in the prebuild workflow, run by hand: anywhere else said, with how.
    if (mode !== "prebuild" && P(part).prebuilt && process.env.CI) {
      throw new Error(`${part} ${target} ${k} is not prebuilt: on a Mac, node scripts/native.ts prebuild --release ${part}:${target} (every target: prebuild --release ${P(part).targets.map((t) => `${part}:${t}`).join(" ")})`);
    }
    if (mode !== "prebuild" && P(part).msvc && (mode === "fetch" || ((onWindows(part, target) || onLinux(part, target)) && process.env.CI))) {
      throw new Error(`${part} ${target} ${k} is not prebuilt: run the prebuild workflow on the branch, gh workflow run prebuild.yml -R ${REPO} --ref ${process.env.GITHUB_REF_NAME || "<branch>"} (or on a Mac, node scripts/native.ts prebuild ${part}:${target})`);
    }
    if (mode === "fetch" || policy === "offline") throw new Error(`${part} ${target} ${k} is not prebuilt (STILLFAIL_NATIVE=${policy || "-"}, ${mode})`);
    // n0's relay is downloaded from n0 whatever the policy: "building" it is that.
    const built = buildHere(part, target, k);
    noteUse(built);
    return built;
  });
  const after = budget || (made ? LOCAL_BUDGET_BYTES : 0);
  if (after) try { trimCache(after); } catch (e) { log(`could not trim the cache: ${(e as Error).message}`); }
  return result;
}

async function get(part: string, target: Target, mode: "any" | "fetch" | "build" | "prebuild" = "any"): Promise<string> {
  return getKey(part, target, key(part, target), mode);
}
async function lockedAsync<T>(dir: string, f: () => Promise<T>): Promise<T> {
  const release = acquire(dir);
  try { return await f(); } finally { release(); }
}
/// For the builds of other parts (the engine needs the shell): synchronously, from the cache or built.
function ensure(part: string, target: Target): string {
  const k = key(part, target);
  const dir = cached(part, target, k);
  if (complete(dir, part, target)) {
    if (!cacheBudget()) { noteUse(dir); return dir; }
    const release = acquire(dir);
    try { if (complete(dir, part, target)) { noteUse(dir); return dir; } } finally { release(); }
  }
  const out = execFileSync(process.execPath, [join(ROOT, "scripts/native.ts"), "path", part, target], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  return out.trim();
}

// ── building ──

function run(cmd: string, args: string[], options: SpawnSyncOptions = {}) {
  const done = spawnSync(cmd, args, { stdio: ["ignore", process.stderr, process.stderr], ...options });
  if (done.error) throw done.error;
  if (done.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: exit ${done.status ?? done.signal}`);
}
function rustEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = homedir();
  return {
    ...process.env,
    PATH: [join(home, ".cargo/bin"), "/opt/homebrew/bin", process.env.PATH].join(delimiter),
    RUSTUP_TOOLCHAIN: TOOLCHAIN,
    CARGO_INCREMENTAL: "0",
    ...extra,
  };
}
/// The toolchain and (when given) the target, installed when missing (serialized behind a lock so parallel builds do
/// not race in rustup).
export function rustTarget(triple?: string) {
  const env = rustEnv();
  // `ensure` runs up to 3 builds in parallel; rustup mutates shared ~/.rustup downloads and toolchain dirs in place,
  // so concurrent installs corrupt the toolchain on fresh runners (45460250774, 45461499107). The lock lives in CACHE
  // (one per user/runner by default; separate STILLFAIL_NATIVE_CACHE dirs on one host do not share it).
  const release = acquire(join(CACHE, ".rustup"));
  try {
    let installed = spawnSync("rustup", ["target", "list", "--installed", "--toolchain", TOOLCHAIN], { env, encoding: "utf8" });
    if (installed.status !== 0) {
      run("rustup", ["toolchain", "install", TOOLCHAIN, "--profile", "minimal"], { env });
      if (triple) installed = spawnSync("rustup", ["target", "list", "--installed", "--toolchain", TOOLCHAIN], { env, encoding: "utf8" });
    }
    if (triple && !(installed.stdout ?? "").split(/\r?\n/).includes(triple)) {
      run("rustup", ["target", "add", "--toolchain", TOOLCHAIN, triple], { env });
    }
  } finally {
    release();
  }
}
function cargo(args: string[], cwd: string, extra: Record<string, string>) {
  const env = rustEnv(extra);
  rustTarget(args[args.indexOf("--target") + 1]!.replace(/\.2\.28$/, ""));
  if (args[0] === "zigbuild") {
    const zig = spawnSync("zig", ["version"], { env, encoding: "utf8" }).stdout?.trim();
    if (zig !== ZIG) log(`zig ${zig ?? "(none)"} here, the key assumes ${ZIG}`);
  }
  run("cargo", args, { cwd, env });
}
/// Where a part's cargo build goes: the job's own target (CI sets CARGO_TARGET_DIR), a directory of its own in it.
const targetDir = (own: string, part: string) => (process.env.CARGO_TARGET_DIR ? join(process.env.CARGO_TARGET_DIR, "native", part) : own);
function androidHome(): string {
  return process.env.ANDROID_HOME ?? (osPlatform() === "darwin" ? join(homedir(), "Library/Android/sdk") : join(homedir(), "Android/Sdk"));
}
function androidEnv(): Record<string, string> {
  const env: Record<string, string> = { ANDROID_HOME: androidHome(), ANDROID_NDK_HOME: join(androidHome(), "ndk", NDK) };
  if (!process.env.JAVA_HOME && existsSync("/usr/libexec/java_home")) env.JAVA_HOME = execFileSync("/usr/libexec/java_home", { encoding: "utf8" }).trim();
  return env;
}
function ndkEnv(): Record<string, string> {
  const ndk = join(androidHome(), "ndk", NDK);
  const llvm = join(ndk, "toolchains/llvm/prebuilt", osPlatform() === "darwin" ? "darwin-x86_64" : "linux-x86_64", "bin");
  const clang = join(llvm, `aarch64-linux-android${ANDROID_API}-clang`);
  if (!existsSync(clang)) throw new Error(`Missing NDK: install ndk;${NDK} in ${androidHome()}`);
  return {
    ...androidEnv(),
    CC_aarch64_linux_android: clang,
    AR_aarch64_linux_android: join(llvm, "llvm-ar"),
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
    // Android 15+ devices may use 16 KiB pages.
    CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS: SHELL_RUSTFLAGS,
  };
}
function findFile(dir: string, match: (path: string) => boolean): string | null {
  if (!existsSync(dir)) return null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { const f = findFile(p, match); if (f) return f; } else if (match(p)) return p;
  }
  return null;
}

// ── publishing (CI on main) ──

function gh(args: string[], options: { allowFail?: boolean; timeout?: number } = {}): string {
  const done = spawnSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 << 20,
    ...(options.timeout ? { timeout: options.timeout, killSignal: "SIGKILL" as const } : {}),
  });
  if ((done.error || done.status !== 0) && !options.allowFail) {
    const stderr = done.stderr?.trim();
    const base = done.error ? done.error.message : done.signal ? `killed by ${done.signal}` : "";
    const detail = base && stderr ? `${base} (${stderr})` : base || stderr || `exit ${done.status}`;
    throw new Error(`gh ${args.join(" ")}: ${detail}`);
  }
  return !done.error && done.status === 0 ? done.stdout : "";
}
const UPLOAD_TIMEOUT_MS = (() => {
  const n = Number(process.env.STILLFAIL_NATIVE_UPLOAD_TIMEOUT_MS ?? 90_000);
  return Number.isFinite(n) && n > 0 ? n : 90_000;
})();
const UPLOAD_RETRY_MS = (() => {
  const n = Number(process.env.STILLFAIL_NATIVE_UPLOAD_RETRY_MS ?? 5_000);
  return Number.isFinite(n) && n >= 0 ? n : 5_000;
})();
// A file put on the release, tried again twice when GitHub's answer does not get through (EOF from the CI Mac,
// mbui-media-runtime 41766375019, 2026-11-04) or a stalled TCP connection hangs `gh release upload` until the 5-minute
// job limit (#45638035846, #45639766227). Never pass `--clobber`: deleting an already-uploaded asset before re-uploading
// creates a 404 window for concurrent downloaders. On failure, verify whether a complete asset is already published (same
// content-addressed key); only delete confirmed incomplete/starter assets by asset ID before retrying.
async function deleteBrokenReleaseAssets(name: string): Promise<boolean> {
  const assets = await listReleaseAssets();
  if (!assets) return false;
  const matching = assets.filter((a) => a.name === name);
  if (matching.some(isPublishedAsset)) return true;
  const broken = matching.filter((a) => !isPublishedAsset(a));
  if (broken.length === 0) return false;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  for (const a of broken) {
    if (token) {
      try {
        const r = await fetch(`${GITHUB_API}/repos/${REPO}/releases/assets/${a.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
          signal: AbortSignal.timeout(30_000),
        });
        await r.body?.cancel().catch(() => {});
      } catch {
        // Leave cleanup to the next attempt or prune.
      }
    } else {
      spawnSync("gh", ["api", "-X", "DELETE", `repos/${REPO}/releases/assets/${a.id}`], {
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
      });
    }
  }
  return false;
}
async function upload(file: string): Promise<"uploaded" | "already_published"> {
  const name = basename(file);
  for (let attempt = 1; ; attempt++) {
    try {
      gh(["release", "upload", RELEASE, file, "-R", REPO], { timeout: UPLOAD_TIMEOUT_MS });
      return "uploaded";
    } catch (e) {
      const already = await publishedNames([name]);
      if (already?.has(name)) {
        console.error(`${name}: already published on ${RELEASE}; skipping duplicate upload`);
        return "already_published";
      }
      if (await deleteBrokenReleaseAssets(name)) {
        console.error(`${name}: already published on ${RELEASE}; skipping duplicate upload`);
        return "already_published";
      }
      if (attempt === 3) throw e;
      console.error(`${name}: not uploaded (try ${attempt}), trying again: ${String(e).trim()}`);
      if (UPLOAD_RETRY_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, UPLOAD_RETRY_MS);
    }
  }
}
// The release keeps the newest KEEP of each part and target (`only`: of those groups, `part-target`). GitHub takes at
// most 1000 assets on a release:
// - GET /releases/tags/<tag> truncates its inline assets array (829 of 1000 on 2026-11-27), and `gh api --paginate`
//   does not paginate a single-object release endpoint, so both prune() and published() paginate /releases/<id>/assets.
// - With 60+ (part, target) slots (and store-only publishers like mbui-figure no longer calling prune), KEEP=20 hit
//   the 1000-asset cap and broke main's natives-build with HTTP 422 (45945559207, 2026-11-27). R2 store keeps 14 days
//   and is queried first, so KEEP=10 with a global RELEASE_ASSET_CAP=800 sweep across all groups keeps headroom.
const KEEP = 10;
const RELEASE_ASSET_CAP = 800;
const MIN_KEEP_UNDER_CAP = 2;
export interface ReleaseAsset { id: number; name: string; created_at: string; size?: number; state?: string }
function isPublishedAsset(a: { name?: string; size?: number; state?: string }): boolean {
  return typeof a.name === "string" && (a.state === undefined || a.state === "uploaded") && (a.size === undefined || a.size > 0);
}

function nextPageUrl(link: string | null, expectedOrigin: string): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m?.[1]) {
      try {
        const u = new URL(m[1]);
        if (u.origin === expectedOrigin) return u.toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function selectPruneTargets(
  rawAssets: ReleaseAsset[],
  keep: number,
  only?: Set<string>,
  cap = RELEASE_ASSET_CAP,
): ReleaseAsset[] {
  const perGroup = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : KEEP;
  const byId = new Map<number, ReleaseAsset>();
  for (const a of rawAssets) byId.set(a.id, a);
  const assets = [...byId.values()];
  const sweepAll = !only || assets.length > cap;
  const groups = new Map<string, ReleaseAsset[]>();
  for (const a of assets) {
    const g = a.name.replace(/-[0-9a-f]{24}\.tar\.gz$/, "");
    const list = groups.get(g);
    if (list) list.push(a);
    else groups.set(g, [a]);
  }
  const del = new Map<number, ReleaseAsset>();
  const kept: { group: string; rank: number; asset: ReleaseAsset }[] = [];
  for (const [g, list] of groups) {
    list.sort((a, b) => (a.created_at !== b.created_at ? (a.created_at < b.created_at ? 1 : -1) : b.id - a.id));
    if (sweepAll || only!.has(g)) {
      for (const a of list.slice(perGroup)) del.set(a.id, a);
      for (let i = 0; i < Math.min(perGroup, list.length); i++) kept.push({ group: g, rank: i, asset: list[i]! });
    } else {
      for (let i = 0; i < list.length; i++) kept.push({ group: g, rank: i, asset: list[i]! });
    }
  }
  let remaining = assets.length - del.size;
  if (remaining > cap) {
    // Still over the global cap: trim oldest excess assets across all groups, preserving at least MIN_KEEP_UNDER_CAP per group.
    const trimmable = kept
      .filter((k) => k.rank >= MIN_KEEP_UNDER_CAP)
      .sort((a, b) => (a.asset.created_at !== b.asset.created_at ? (a.asset.created_at < b.asset.created_at ? -1 : 1) : a.asset.id - b.asset.id));
    for (const k of trimmable) {
      if (remaining <= cap) break;
      del.set(k.asset.id, k.asset);
      remaining--;
    }
  }
  return [...del.values()];
}

async function listReleaseAssets(): Promise<ReleaseAsset[] | null> {
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const apiOrigin = new URL(GITHUB_API).origin;
  if (token) {
    try {
      const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
      const r = await fetch(`${GITHUB_API}/repos/${REPO}/releases/tags/${encodeURIComponent(RELEASE)}`, {
        headers,
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) {
        const rel = await r.json() as { id?: number; assets?: ReleaseAsset[] };
        if (typeof rel.id === "number" && Number.isSafeInteger(rel.id) && rel.id > 0) {
          const all: ReleaseAsset[] = [];
          const seen = new Set<number>();
          let nextUrl: string | null = `${GITHUB_API}/repos/${REPO}/releases/${rel.id}/assets?per_page=100`;
          let ok = true;
          while (nextUrl) {
            const p = await fetch(nextUrl, { headers, signal: AbortSignal.timeout(30_000) });
            if (!p.ok) { await p.body?.cancel().catch(() => {}); ok = false; break; }
            const items = await p.json() as ReleaseAsset[];
            for (const a of items) {
              if (!seen.has(a.id)) { seen.add(a.id); all.push(a); }
            }
            nextUrl = nextPageUrl(p.headers.get("link"), apiOrigin);
          }
          if (ok) return all;
        } else if (Array.isArray(rel.assets)) {
          return rel.assets;
        }
      } else {
        const rateLimited = r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0";
        await r.body?.cancel().catch(() => {});
        if (rateLimited) return null;
      }
    } catch {
      // (gh, as without a token)
    }
  }
  const relId = gh(["api", `repos/${REPO}/releases/tags/${RELEASE}`, "--jq", ".id"], { allowFail: true, timeout: 30_000 }).trim();
  if (!/^\d+$/.test(relId)) return null;
  // Emit one JSON object per line (NDJSON): `gh api --paginate` does not allow `--slurp` together with `--jq`.
  const done = spawnSync(
    "gh",
    ["api", "--paginate", `repos/${REPO}/releases/${relId}/assets?per_page=100`, "--jq", ".[] | {id, name, created_at, size, state}"],
    { encoding: "utf8", maxBuffer: 64 << 20, timeout: 30_000, killSignal: "SIGKILL" },
  );
  if (done.error || done.status !== 0) return null;
  try {
    const all: ReleaseAsset[] = [];
    const seen = new Set<number>();
    for (const line of done.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const a = JSON.parse(trimmed) as ReleaseAsset;
      if (!seen.has(a.id)) { seen.add(a.id); all.push(a); }
    }
    return all;
  } catch {
    return null;
  }
}

async function prune(keep: number, only?: Set<string>): Promise<void> {
  // (a list GitHub's answer did not get through for prunes nothing, left for the next prune as one DELETE dropped is
  // below: an EOF on it failed main's mbui-media-runtime film with both its programs already published, 89ddb06c
  // 42961511598, 2026-11-11)
  const assets = await listReleaseAssets();
  if (!assets) {
    console.log(`the release's assets not listed: the next prune prunes them`);
    return;
  }
  const targets = selectPruneTargets(assets, keep, only);
  if (targets.length === 0) return;
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  // (one GitHub dropped is left for the next prune: an EOF on one DELETE failed main's natives job, 6484574c, 2026-11-04)
  if (token) {
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
    await inTurn(targets, 4, async (a) => {
      try {
        const r = await fetch(`${GITHUB_API}/repos/${REPO}/releases/assets/${a.id}`, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(30_000),
        });
        await r.body?.cancel().catch(() => {});
        console.log(r.ok || r.status === 404 ? `deleted ${a.name}` : `${a.name} not deleted (HTTP ${r.status}): the next prune deletes it`);
      } catch (e) {
        console.log(`${a.name} not deleted (${(e as Error).message}): the next prune deletes it`);
      }
    });
    return;
  }
  for (const a of targets) {
    const done = spawnSync("gh", ["api", "-X", "DELETE", `repos/${REPO}/releases/assets/${a.id}`], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    const why = (done.error ? done.error.message : done.signal ? `killed by ${done.signal}` : done.stderr).trim();
    console.log(!done.error && done.status === 0 ? `deleted ${a.name}` : `${a.name} not deleted (${why}): the next prune deletes it`);
  }
}
async function published(): Promise<Set<string> | null> {
  // Paginated /releases/<id>/assets via fetch (with gh fallback), since /releases/tags/<tag> truncates inline assets.
  const assets = await listReleaseAssets();
  return assets ? new Set(assets.filter(isPublishedAsset).map((a) => a.name)) : null;
}
/** Look up a specific set of release asset names via one GraphQL request per 40 names (0 REST quota), falling back to
 * paginated REST `published()` when no token is present or GraphQL is unavailable. */
async function publishedNames(names: string[]): Promise<Set<string> | null> {
  if (names.length === 0) return new Set<string>();
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  const slash = REPO.indexOf("/");
  if (token && slash > 0 && slash < REPO.length - 1) {
    const owner = REPO.slice(0, slash);
    const repoName = REPO.slice(slash + 1);
    const unique = [...new Set(names)];
    const found = new Set<string>();
    let ok = true;
    try {
      for (let off = 0; off < unique.length; off += 40) {
        const batch = unique.slice(off, off + 40);
        const varDecls = ["$owner:String!", "$repo:String!", "$tag:String!"];
        const fields: string[] = [];
        const variables: Record<string, string> = { owner, repo: repoName, tag: RELEASE };
        batch.forEach((name, i) => {
          varDecls.push(`$n${i}:String!`);
          fields.push(`a${i}:releaseAssets(first:1,name:$n${i}){nodes{name size}}`);
          variables[`n${i}`] = name;
        });
        const query = `query(${varDecls.join(",")}){repository(owner:$owner,name:$repo){release(tagName:$tag){${fields.join(" ")}}}}`;
        const r = await fetch(`${GITHUB_API}/graphql`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/vnd.github+json" },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!r.ok) { await r.body?.cancel().catch(() => {}); ok = false; break; }
        const body = await r.json() as {
          data?: { repository?: { release?: Record<string, { nodes?: { name?: string; size?: number }[] }> | null } };
          errors?: unknown[];
        };
        const release = body.data?.repository?.release;
        if ((Array.isArray(body.errors) && body.errors.length > 0) || !release) { ok = false; break; }
        for (let i = 0; i < batch.length; i++) {
          const nodes = release[`a${i}`]?.nodes;
          if (!Array.isArray(nodes)) { ok = false; break; }
          for (const node of nodes) {
            if (typeof node?.name === "string" && (node.size === undefined || node.size > 0)) found.add(node.name);
          }
        }
        if (!ok) break;
      }
      if (ok) return found;
    } catch {
      // Fall back to REST release asset listing.
    }
  }
  return published();
}
/// A fetch asked again, ATTEMPTS times in all and RETRY_MS × the tries so far between, when it threw (a connection or
/// its body broken off: one `fetch failed` ended main's store-sync after seven parts downloaded, none put, 44669202703,
/// 2026-11-20) or answered 5xx or 429; read takes an answer's body inside the try, so a body cut short is asked again
/// too. Each try is given its own init (a fresh AbortSignal.timeout). What still fails is thrown, or answered.
async function fetchRetry<T>(url: string, init: () => RequestInit, read: (r: Response) => Promise<T>, attempts = ATTEMPTS): Promise<{ response: Response; value: T | null }> {
  for (let n = 1; ; n++) {
    try {
      const response = await fetch(url, init());
      if (passing(response.status) && n < attempts) await response.body?.cancel().catch(() => {});
      else if (!response.ok) { await response.body?.cancel().catch(() => {}); return { response, value: null }; }
      else return { response, value: await read(response) };
    } catch (e) {
      if (n >= attempts) throw e;
    }
    await pause(RETRY_MS * n);
  }
}
async function exists(name: string): Promise<boolean> {
  const { response } = await fetchRetry(`${GITHUB}/${REPO}/releases/download/${RELEASE}/${name}`,
    () => ({ method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(30_000) }), async () => null);
  return response.status === 302 || response.status === 200;
}
/// Whether the store of prebuilt parts has it (asked twice when the first try threw: one break taken for its lack sent
/// the part to be downloaded and put again).
async function inStore(name: string, opts?: { attempts?: number; timeoutMs?: number }): Promise<boolean> {
  const attempts = opts?.attempts ?? 2;
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  for (let n = 1; ; n++) {
    try {
      // (its first byte: the store answers HEAD 404 for what it has)
      const r = await fetchNative(`${STORE}/${name}`, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      await r.body?.cancel();
      return r.ok;
    } catch {
      if (n >= attempts) return false;
    }
    await pause(RETRY_MS * n);
  }
}
/// Each of items through f, at most `width` at once, the answers in the items' order.
async function inTurn<T, U>(items: T[], width: number, f: (item: T) => Promise<U>): Promise<U[]> {
  const out: U[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await f(items[i]!); }
  }));
  return out;
}
// pigz gzips on every core (a reader's package took ~10 s of one with tar's gzip): the same .tar.gz, read by tar -xzf
// and gunzipSync. --use-compress-program, which GNU tar and bsdtar both take (bsdtar's -I is -T); not on Windows;
// STILLFAIL_NO_PIGZ=1 turns it off.
let pigzHere: boolean | undefined;
const pigz = (): boolean =>
  (pigzHere ??= osPlatform() !== "win32" && process.env.STILLFAIL_NO_PIGZ !== "1" && spawnSync("pigz", ["--version"], { stdio: "ignore" }).status === 0);
function pack(dir: string, name: string, into: string): string {
  const file = join(into, name);
  run(TAR, pigz() ? ["--use-compress-program=pigz", "-cf", file, "-C", dir, "."] : ["-czf", file, "-C", dir, "."]);
  return file;
}

// ── commands ──

export const pair = (args: string[]): [string, Target] => {
  const part = args[0] ?? fail("which part?");
  P(part);
  const target = (args[1] as Target) ?? defaultTarget(part);
  if (!P(part).targets.includes(target)) throw new Error(`${part} has no target ${target} (${P(part).targets.join(", ")})`);
  return [part, target];
};
const mainFile = (part: string, target: Target, dir: string) => join(dir, P(part).files(target)[0]!);

async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  useTree = ["status", "missing", "ensure", "prebuild", "store-sync"].includes(cmd ?? "") || (cmd === "run" && args.indexOf("--") > 1);
  switch (cmd) {
    case "key": { const [p, t] = pair(args); console.log(key(p, t)); return; }
    // A Windows release's programs (scripts/station-bundle.sh): check-win DIR TARGET [--redist NAME]…
    case "check-win": {
      const [dir, t, ...more] = args;
      if (!dir || !t || !WIN(t as Target)) throw new Error("usage: native.ts check-win <dir> <win32-x64|win32-arm64> [--redist <file name>]…");
      const redist = more.flatMap((a, i) => (more[i - 1] === "--redist" ? [a] : []));
      for (const line of checkWinPrograms(resolve(dir), t as Target, redist)) console.log(line);
      return;
    }
    case "path": { const [p, t] = pair(args); console.log(await get(p, t)); return; }
    case "file": { const [p, t] = pair(args); console.log(mainFile(p, t, await get(p, t))); return; }
    case "file-key": {
      const [p, target, k] = args;
      if (!p || !target || !k || args.length !== 3 || !/^[0-9a-f]{24}$/.test(k) || !P(p).targets.includes(target as Target)) {
        throw new Error("usage: native.ts file-key <part> <target> <24-digit key>");
      }
      const t = target as Target;
      const dir = await getKey(p, t, k, "fetch");
      const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      if (manifest.part !== p || manifest.target !== t || manifest.key !== k) {
        throw new Error(`${p} ${t} ${k}: cached manifest does not match the requested version`);
      }
      console.log(mainFile(p, t, dir));
      return;
    }
    case "fetch": { const [p, t] = pair(args); console.log(await get(p, t, "fetch")); return; }
    // The cache within STILLFAIL_NATIVE_CACHE_MAX_BYTES, for jobs that get no part (.github/actions/setup-mac/prune-disk.sh).
    case "trim": { trimCache(cacheBudget() || LOCAL_BUDGET_BYTES); return; }
    case "build": { const [p, t] = pair(args); console.log(await get(p, t, "build")); return; }
    case "run": {
      const at = args.indexOf("--");
      if (at < 1) throw new Error("usage: native.ts run <part>… -- <command…>");
      const env = { ...process.env };
      for (const part of args.slice(0, at)) {
        const [p, t] = pair([part]);
        const name = P(p).env;
        if (!name) throw new Error(`${p} has no variable`);
        if (!env[name]) env[name] = mainFile(p, t, await get(p, t));
      }
      const [command, ...rest] = args.slice(at + 1);
      const done = spawnSync(command ?? fail("no command"), rest, { stdio: "inherit", env });
      process.exit(done.status ?? 1);
    }
    case "iroh-pkg": {
      const out = resolve(args[0] ?? join(ROOT, "web/src/core/iroh-pkg"));
      const k = key("iroh-wasm", "wasm32");
      // Put there once per key: a dev server watching it sees a change only when there is one.
      if (existsSync(join(out, ".key")) && readFileSync(join(out, ".key"), "utf8").trim() === k && !existsSync(join(out, ".stand-in"))) { console.log(out); return; }
      const dir = await get("iroh-wasm", "wasm32");
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      for (const f of P("iroh-wasm").files("wasm32")) copyFileSync(join(dir, f), join(out, f));
      // When this core was put here: a page on a newer one starts its own worker, and the older retires (web/src/core/built.ts).
      writeFileSync(join(out, "built.js"), `export const BUILT_AT = ${Date.now()};\n`);
      writeFileSync(join(out, "built.d.ts"), "export declare const BUILT_AT: number;\n");
      writeFileSync(join(out, ".key"), k + "\n");
      console.log(out);
      return;
    }
    case "status": {
      const allNames = Object.entries(PARTS).flatMap(([p, part]) => part.targets.map((t) => asset(p, t, key(p, t))));
      const remote = await publishedNames(allNames);
      for (const [p, part] of Object.entries(PARTS)) for (const t of part.targets) {
        const k = key(p, t);
        const local = complete(cached(p, t, k), p, t) ? "cached" : "-";
        const up = remote ? (remote.has(asset(p, t, k)) ? "published" : "-") : (await exists(asset(p, t, k))) ? "published" : "-";
        console.log(`${p.padEnd(12)} ${t.padEnd(14)} ${k}  ${local.padEnd(7)} ${up}`);
      }
      return;
    }
    case "parts": {
      // What `ensure` and `missing` take without parts named, one a line (CI's natives-main takes them less one).
      for (const [p, t] of defaults(args.includes("--windows"), args.includes("--mac"), args.includes("--linux"))) console.log(`${p}:${t}`);
      return;
    }
    case "missing": {
      // Each part (default: all of ours) the release lacks, one a line: CI's plan skips the natives job when none is.
      // --windows: those only Windows builds (the natives-win job's); --mac: Apple's (natives-mac); --linux: the rest
      // that CI builds on ci-1 (natives); without them, all of ours that CI builds. Flags and parts named together are
      // all of them, each once (`missingWanted`): plan asks once for every list it splits (pipeline.yml's natives step).
      // --prebuilt: the prebuilt ones (`msvc`) that neither the store nor the release has (the prebuild workflow's).
      if (args.includes("--prebuilt")) {
        for (const [p, t] of ours()) {
          if (!P(p).msvc && !P(p).prebuilt) continue;
          const name = asset(p, t, key(p, t));
          if (!(await inStore(name)) && !(await exists(name))) console.log(`${p}:${t}`);
        }
        return;
      }
      const wanted = missingWanted(args);
      // Check the R2 store first (8 in flight, 5 s single-try probe, 0 GitHub API calls). Only parts absent from the
      // store (or on transient R2 slowness) are looked up against the GitHub release via GraphQL (0 REST quota), then
      // paginated REST fallback.
      const entries = wanted.map(([p, t]) => ({ p, t, name: asset(p, t, key(p, t)) }));
      const stored = await inTurn(entries, 8, ({ name }) => inStore(name, { attempts: 1, timeoutMs: 5_000 }));
      const lackingStore = entries.filter((_, i) => !stored[i]);
      if (lackingStore.length === 0) return;
      const remote = (await publishedNames(lackingStore.map((e) => e.name))) ?? fail("the release's assets could not be listed");
      for (const { p, t, name } of lackingStore) {
        if (!remote.has(name)) console.log(`${p}:${t}`);
      }
      return;
    }
    case "ensure": {
      let publish = false, publishStore = false, outbox = "", windows = false, mac = false, linux = false;
      const wanted: [string, Target][] = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--publish") publish = true;
        else if (args[i] === "--publish-store") publishStore = true;
        else if (args[i] === "--windows") windows = true;
        else if (args[i] === "--mac") mac = true;
        else if (args[i] === "--linux") linux = true;
        else if (args[i] === "--outbox") outbox = args[++i] ?? fail("--outbox DIR");
        else { const [p, t] = args[i]!.split(":"); wanted.push(pair(t ? [p!, t] : [p!])); }
      }
      // Default: all of ours that this kind of machine builds (--windows: MSVC's; --mac: Apple's; --linux: ci-1's).
      if (wanted.length === 0) wanted.push(...defaults(windows, mac, linux));
      if (publish && publishStore) fail("cannot combine --publish and --publish-store");
      const needRemote = publish || publishStore || Boolean(outbox);
      // Those not here yet, each in a process of its own, three side by side: one after another a branch that changed
      // the shell built shell-station and the reader for each target in turn, its natives job stopped at its 5 minutes
      // (opus-screen-audio 43149224744; the reader's three alone 217 s, mbui-halt-flush-prototype 43154389365,
      // 2026-11-12). What two of them share (shell-apple, a reader's moon build) one takes and the other waits for
      // (`get`'s lock, moon's).
      const todo = wanted.filter(([p, t]) => !complete(cached(p, t, key(p, t)), p, t));
      // (--publish-store: the release not asked, only the store; cache-only `ensure` with every wanted part already
      // cached asks neither GitHub nor the store — probing the store serially for already-cached parts burned 62 s per
      // part when R2 timed out from Shanghai, cutting natives-mac-main at 5 minutes, 46084334509)
      const listed = publish || (!publishStore && (Boolean(outbox) || todo.length > 0))
        ? await publishedNames(wanted.map(([p, t]) => asset(p, t, key(p, t))))
        : null;
      const remote = listed ?? new Set<string>();
      // Its assets listed: it is there. Else asked again, and said missing only when GitHub says so: a request that did
      // not get through (EOF) was taken for a missing release (mbui-media-runtime 41457910309).
      if (publish && listed === null) {
        try {
          gh(["release", "view", RELEASE, "-R", REPO, "--json", "name"], { timeout: 30_000 });
        } catch (e) {
          if (!/release not found/i.test(String(e))) throw e;
          throw new Error(`the release ${RELEASE} is not on ${REPO}: make it once`);
        }
      }
      if (outbox) mkdirSync(outbox, { recursive: true });
      // Parallelize both multi-part builds AND multi-part release uploads (cached parts with todo.length === 0 would
      // otherwise upload sequentially in one thread and burn the 5-minute job limit if any single upload stalls).
      const toPublish = publish ? wanted.filter(([p, t]) => !remote.has(asset(p, t, key(p, t))))
        : publishStore && wanted.length > 1 && !process.env.STILLFAIL_NATIVE_ONE ? (await Promise.all(wanted.map(async (w) => (await inStore(asset(w[0], w[1], key(...w)))) ? [] : [w]))).flat()
        : [];
      if ((todo.length > 1 || toPublish.length > 1) && !process.env.STILLFAIL_NATIVE_ONE) {
        const flags = [...(publish ? ["--publish"] : []), ...(publishStore ? ["--publish-store"] : []), ...(outbox ? ["--outbox", outbox] : []), ...(windows ? ["--windows"] : []), ...(mac ? ["--mac"] : []), ...(linux ? ["--linux"] : [])];
        const one = (p: string, t: Target) => new Promise<number>((done) => {
          const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "ensure", ...flags, `${p}:${t}`],
            { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, STILLFAIL_NATIVE_ONE: "1" } });
          child.on("exit", (code) => done(code ?? 1));
        });
        if (!needRemote) {
          for (const [p, t] of wanted) {
            const k = key(p, t);
            if (complete(cached(p, t, k), p, t)) {
              // Go through get() so cache locking and noteUse() mark cached parts as used before workers run trimCache().
              await get(p, t, "any");
              console.log(`${p} ${t} ${k}: cached (0 s)`);
            }
          }
        }
        const queue = needRemote ? [...wanted] : [...todo];
        const failed: string[] = [];
        await Promise.all([0, 1, 2].map(async () => {
          for (let next = queue.shift(); next; next = queue.shift()) if (await one(...next)) failed.push(next.join(":"));
        }));
        if (failed.length) throw new Error(`not got: ${failed.join(" ")}`);
        return;
      }
      const work = join(tmpdir(), `stillfail-native-${process.pid}`);
      mkdirSync(work, { recursive: true });
      const publishedNow = new Set<string>();
      try {
        for (const [p, t] of wanted) {
          const k = key(p, t);
          const name = asset(p, t, k);
          const before = complete(cached(p, t, k), p, t);
          // Known absent from the release and the store, and not in the inbox: built without asking the download endpoint
          // first, whose 404 its edge then kept serving to the jobs fetching the part just published (44892476775).
          const inboxed = Boolean(process.env.STILLFAIL_NATIVE_INBOX && existsSync(join(process.env.STILLFAIL_NATIVE_INBOX, name)));
          // (in the store, where store-sync keeps what the release pruned: not published again; skip remote probes
          // when warming the local cache alone and the part is already cached or in the inbox)
          const there = needRemote || (!before && !inboxed) ? (remote.has(name) || (await inStore(name))) : false;
          const started = Date.now();
          const dir = await get(p, t, !before && (listed !== null || publishStore) && !there && !inboxed ? "build" : "any");
          const took = ((Date.now() - started) / 1000).toFixed(0);
          const how = before ? "cached" : JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).from === "built" ? "built" : "downloaded";
          let note = "";
          if (!there && publish) {
            // Re-check before uploading so a concurrent main publisher (main-natives-linux.yml vs pipeline.yml)
            // does not trigger `--clobber` deletion of a live asset while downstream jobs are downloading it.
            const publishedAfterBuild = await publishedNames([name]);
            if (publishedAfterBuild?.has(name)) {
              note = ", published already";
            } else {
              const file = pack(dir, name, work);
              const result = await upload(file);
              if (result === "uploaded") {
                publishedNow.add(`${p}-${t}`);
                note = " → published";
              } else {
                note = ", published already";
              }
            }
          } else if (!there && publishStore) {
            mkdirSync(join(work, "natives"), { recursive: true });
            pack(dir, name, join(work, "natives"));
            run("sh", [join(ROOT, "scripts/release-put.sh"), "--files", work], { stdio: "inherit" });
            note = " → store";
          } else if (!there && outbox) {
            pack(dir, name, outbox);
            note = " → outbox";
          }
          console.log(`${p} ${t} ${k}: ${how} (${took} s)${there ? ", published already" : note}`);
        }
      } finally { rmSync(work, { recursive: true, force: true }); }
      if (publishedNow.size) await prune(KEEP, publishedNow);
      return;
    }
    case "prebuild": {
      const toRelease = args.includes("--release");
      const wanted: [string, Target][] = [];
      for (const a of args.filter((a) => a !== "--release")) { const [p, t] = a.split(":"); wanted.push(pair(t ? [p!, t] : [p!])); }
      // (none named: Windows' parts this machine builds, a Windows one's own machine's alone (x64 Windows builds no
      // ARM64 shell or engine), a Mac's all of them, cross)
      if (wanted.length === 0) for (const [p, t] of ours()) if (onWindows(p, t) && (osPlatform() !== "win32" || t === host())) wanted.push([p, t]);
      const work = join(tmpdir(), `stillfail-prebuild-${process.pid}`);
      mkdirSync(join(work, "natives"), { recursive: true });
      let any = false;
      for (const [p, t] of wanted) {
        const k = key(p, t);
        const name = asset(p, t, k);
        // (in either: fetch takes it from both, and main's store-sync copies the release's into the store)
        if ((await inStore(name)) || (await exists(name))) { console.log(`${p} ${t} ${k}: there already`); continue; }
        const started = Date.now();
        const dir = await get(p, t, "prebuild");
        // (a Windows part's programs checked before anything of it is put: one put is never built again)
        if (WIN(t)) for (const line of checkWinPrograms(dir, t)) console.log(`${p} ${t}: ${line}`);
        pack(dir, name, join(work, "natives"));
        console.log(`${p} ${t} ${k}: ready (${((Date.now() - started) / 1000).toFixed(0)} s), putting it in the ${toRelease ? "release" : "store"}`);
        any = true;
      }
      try {
        if (any && toRelease) {
          for (const f of readdirSync(join(work, "natives"))) await upload(join(work, "natives", f));
          await prune(KEEP, new Set(wanted.map(([p, t]) => `${p}-${t}`)));
        }
        else if (any) run("sh", [join(ROOT, "scripts/release-put.sh"), "--files", work], { stdio: "inherit" });
      } finally { rmSync(work, { recursive: true, force: true }); }
      return;
    }
    case "store-sync": {
      const work = join(tmpdir(), `stillfail-store-sync-${process.pid}`);
      mkdirSync(join(work, "natives"), { recursive: true });
      let any = false;
      try {
        // (not the tests' program, pion-harness: only check-core runs it, from the release)
        const parts = ours().filter(([p]) => p !== "pion-harness").map(([p, t]) => ({ p, t, name: asset(p, t, key(p, t)) }));
        // (the store asked 8 at a time, and the release once for all it lacks, by its API: each asked in turn, a HEAD
        // a part for the release, was ~45 s of the job, 44669202703)
        const stored = await inTurn(parts, 8, ({ name }) => inStore(name));
        const lackingNames = parts.filter((_, i) => !stored[i]).map(({ name }) => name);
        const release = lackingNames.length === 0 ? null : await publishedNames(lackingNames);
        for (const [i, { p, t, name }] of parts.entries()) {
          if (stored[i]) { console.log(`${name}: in the store`); continue; }
          // (one the release does not give now is left for main's next run, as prune leaves one GitHub dropped)
          try {
            if (!(release ? release.has(name) : await exists(name))) { console.log(`${name}: in neither (prebuild it: the prebuild workflow, or node scripts/native.ts prebuild ${p}:${t})`); continue; }
            const { response, value } = await fetchRetry(`${GITHUB}/${REPO}/releases/download/${RELEASE}/${name}`,
              () => ({ redirect: "follow", signal: AbortSignal.timeout(300_000) }), async (r) => Buffer.from(await r.arrayBuffer()));
            if (value === null) { console.log(`${name}: the release answered ${response.status}; the next run copies it`); continue; }
            writeFileSync(join(work, "natives", name), value);
          } catch (e) {
            const cause = (e as Error & { cause?: Error }).cause?.message;
            console.log(`${name}: the release failed (${(e as Error).message}${cause ? `: ${cause}` : ""}); the next run copies it`);
            continue;
          }
          console.log(`${name}: from the release, to the store`);
          any = true;
        }
        if (any) run("sh", [join(ROOT, "scripts/release-put.sh"), "--files", work], { stdio: "inherit" });
      } finally { rmSync(work, { recursive: true, force: true }); }
      return;
    }
    case "prune": {
      const keep = args[0] === undefined ? KEEP : Number(args[0]);
      if (!Number.isInteger(keep) || keep < 1) throw new Error(`prune: keep must be a positive integer, got ${args[0]}`);
      await prune(keep);
      return;
    }
    default:
      process.stderr.write(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n") + "\n");
      process.exit(cmd ? 2 : 0);
  }
}

/// A Windows part's programs and libraries (.exe, .dll, a Node addon's .node, anywhere in `dir`), each for its target's machine (PE's
/// IMAGE_FILE_MACHINE: x64's 0x8664, ARM64's 0xAA64) and naming no Visual C++ redistributable's DLL (MSVCP*, VCRUNTIME*)
/// among its imports: a clean Windows has the UCRT, not those. Throws naming each that is not; else says each.
/// `redist`: the file names allowed the redistributable all the same (a release's agent-desktop.exe, its upstream's MSVC
/// build: every Windows station has carried it so).
export function checkWinPrograms(dir: string, t: Target, redist: string[] = []): string[] {
  const want = t === "win32-arm64" ? 0xaa64 : t === "win32-x64" ? 0x8664 : fail(`no Windows machine for ${t}`);
  const said: string[] = [], bad: string[] = [];
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : /\.(exe|dll|node)$/i.test(e.name) ? [join(d, e.name)] : []);
  for (const f of walk(dir).sort()) {
    const rel = f.slice(dir.length + 1).replaceAll("\\", "/");
    const pe = peOf(readFileSync(f));
    if (!pe) { bad.push(`${rel}: not a PE program`); continue; }
    const needs = pe.imports.filter((i) => /^(msvcp|vcruntime)\d*(_\w+)?\.dll$/i.test(i));
    said.push(`${rel}: machine 0x${pe.machine.toString(16).toUpperCase()}, ${pe.imports.length} DLLs imported`);
    if (pe.machine !== want) bad.push(`${rel}: machine 0x${pe.machine.toString(16)}, not ${t}'s 0x${want.toString(16)}`);
    if (needs.length && !redist.includes(basename(f))) bad.push(`${rel}: needs the Visual C++ redistributable (${needs.join(", ")})`);
  }
  if (said.length === 0) bad.push("no .exe or .dll in it");
  if (bad.length) throw new Error(`${t}'s programs: ${bad.join("; ")}`);
  return said;
}
/// A PE file's machine and the DLLs its import table names (null when it is no PE file).
export function peOf(b: Buffer): { machine: number; imports: string[] } | null {
  if (b.length < 64 || b.readUInt16LE(0) !== 0x5a4d) return null;
  const pe = b.readUInt32LE(0x3c);
  if (pe + 24 > b.length || b.readUInt32LE(pe) !== 0x4550) return null;
  const machine = b.readUInt16LE(pe + 4), sections = b.readUInt16LE(pe + 6), optSize = b.readUInt16LE(pe + 20);
  const opt = pe + 24, magic = b.readUInt16LE(opt);
  // (the data directories after the optional header's fixed part: PE32+'s at 112, PE32's at 96; the import table second)
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const sectionAt = opt + optSize;
  const toOffset = (rva: number): number | null => {
    for (let i = 0; i < sections; i++) {
      const sh = sectionAt + i * 40;
      const va = b.readUInt32LE(sh + 12), size = Math.max(b.readUInt32LE(sh + 8), b.readUInt32LE(sh + 16)), raw = b.readUInt32LE(sh + 20);
      if (rva >= va && rva < va + size) return rva - va + raw;
    }
    return null;
  };
  const imports: string[] = [];
  const importRva = dirs + 16 <= sectionAt ? b.readUInt32LE(dirs + 8) : 0;
  let at = importRva ? toOffset(importRva) : null;
  for (; at !== null && at + 20 <= b.length; at += 20) {
    const nameRva = b.readUInt32LE(at + 12);
    if (nameRva === 0) break;
    const o = toOffset(nameRva);
    if (o === null) break;
    const end = b.indexOf(0, o);
    imports.push(b.toString("latin1", o, end < 0 ? b.length : end));
  }
  return { machine, imports };
}

/// What `missing` asks of the release: each flag's defaults (--windows, --mac, --linux) and each part named, in that
/// order, each once; with neither, all of ours CI builds. One flag and no part, or parts and no flag, is what it was.
export function missingWanted(args: string[]): [string, Target][] {
  const flags = ["--windows", "--mac", "--linux"];
  const wanted: [string, Target][] = [];
  for (const f of flags) if (args.includes(f)) wanted.push(...defaults(f === "--windows", f === "--mac", f === "--linux"));
  for (const a of args.filter((a) => !flags.includes(a))) { const [p, t] = a.split(":"); wanted.push(pair(t ? [p!, t] : [p!])); }
  if (wanted.length === 0) wanted.push(...defaults(false, false, false));
  const seen = new Set<string>();
  return wanted.filter(([p, t]) => !seen.has(`${p}:${t}`) && !!seen.add(`${p}:${t}`));
}

/// What `ensure` and `missing` take where no part is named: all of ours that this kind of machine builds (--windows:
/// MSVC's; --mac: Apple's; --linux: ci-1's; none of them: all but MSVC's), never what is prebuilt by hand.
export function defaults(windows: boolean, mac: boolean, linux: boolean): [string, Target][] {
  const wanted: [string, Target][] = [];
  for (const [p, t] of ours()) {
    if (onWindows(p, t) !== windows || onLinux(p, t) || P(p).prebuilt) continue;
    if (!windows && mac && !(t in APPLE_TRIPLES)) continue;
    if (!windows && linux && (t in APPLE_TRIPLES)) continue;
    wanted.push([p, t]);
  }
  return wanted;
}

/// Every part and target of ours CI publishes (n0's relay is not ours to publish).
function ours(): [string, Target][] {
  const all: [string, Target][] = [];
  for (const [p, part] of Object.entries(PARTS)) if (p !== "iroh-relay") for (const t of part.publish ?? part.targets) all.push([p, t]);
  return all;
}

/// Every part's name.
export const partNames = (): string[] => Object.keys(PARTS);
/// What a part is made of, as paths in the repository: for every target.
export const inputsOf = (part: string): string[] => [...new Set(P(part).targets.flatMap((t) => inputsFor(P(part), t)))];
/// The targets a part is built for.
export const targetsOf = (part: string): string[] => P(part).targets;
/// The files a part's artifact holds for a target.
export const filesOf = (part: string, target: string): string[] => P(part).files(target as Target);
/// Whether there is such a part.
export const isPart = (name: string): boolean => Object.hasOwn(PARTS, name);

if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => {
    log((e as Error).message);
    process.exit(1);
  });
}
