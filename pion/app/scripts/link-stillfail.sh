#!/bin/sh
# Link the pure-Pion still.fail UI (`STILLFAIL_CORE=pion`, `packages/stillfail_host`) into an app's program or Android
# JNI library: what `scripts/{mac-app,ios,linux,win,android-pion}.sh` run. It builds the static library
# (`build-stillfail.sh`), builds Pion's runtime for the target and links the two with the system libraries the native
# code takes and the core's own parts, given after the output path as the linker takes them (`-lstillfail_shell`,
# rpaths and an allocator's object). The link leaves no symbol unresolved, or fails.
#
# The system libraries are read, never written here: every `[link]`, `[link.<os>]` and `[link.<target>]` (`libs`,
# `frameworks`, `objects`, `flags`, `search_paths`, `rpaths`) of the host package
# (`stillfail_host`) and the packages it depends on (`[dependencies]`, as `pionc fetch pion/app` resolves them: invar's
# `packages/host` at the pinned rev among them), the very lists pionc compiled the library's C for. Only what is the
# platform's own way of linking is said below (macOS's weak MetricKit, GNU ld's archive group, Windows' stack,
# Android's JNI library).
#
# Every app links its terminals (`pion/app/native/terminal_ghostty.c` over libghostty-vt, `scripts/native.ts`'s
# `ghostty-vt` for the target): that file compiled here with libghostty-vt's headers and invar's `compat/`, its object
# linked as an object (so its `mb_host_term_*` take the place of `term.h`'s defaults: the file says why) with the
# static library (Windows: the DLL's import library; `win.sh` carries `ghostty-vt.dll` beside the program). The link
# fails where the program's `mb_host_term_open` is not that file's or it calls into no libghostty-vt.
#
# Usage:
#   sh pion/app/scripts/link-stillfail.sh <macos|ios-sim|ios|linux|windows|android> <out_program> [core link args...]
#
# android links a JNI library (`libinvar_android.so`: invar's `dev.invar.Native` loads it) for arm64-v8a, whole: the
# library, Pion's runtime, the core's parts given (`-lstillfail_shell`), with
# `-Bsymbolic` (QBE addresses Pion's globals PC-relatively) and `--no-undefined`.
#
# Environment:
#   STILLFAIL_CORE     pion (the default and the only one: the pure-Pion client core, zero Hermes)
#   STILLFAIL_RERECORD 1 with pion on Linux: the recording app (`packages/stillfail_host_rerecord`, build-stillfail.sh's)
#   PIONC              pionc (as build-stillfail.sh)
#   STILLFAIL_UI_LIB   the static library already built for this platform (default: built in STILLFAIL_UI_WORK)
#   STILLFAIL_UI_WORK  where the static library and the runtime are built (default: beside the program; an app bundle's
#                      program gives another, outside the bundle)
#   PION_RT_LIB        Pion's runtime already built for this target, else built from
#   PION_RT_SRC        pion_rt.c (default <pionc>/../share/pion/runtime/pion_rt.c; on macOS the libpionrt.a beside a
#                      bootstrapped pionc when there is no source)
#   PION_RT_CFLAGS     more flags for that pion_rt.c (android-pion.sh's: its allocator, PION_RT_MALLOC and the rest,
#                      whose object then goes among the core link args)
#   MACOSX_DEPLOYMENT_TARGET  macOS: the oldest macOS the program runs on (the UI and the runtime are built for it too)
#   MBUI_WIN_ARCH      windows: x64 (default) or arm64
#   CC / CXX           linux: the C compiler (default cc); windows: clang / clang++ for x86_64-pc-windows-msvc, or
#                      aarch64-pc-windows-msvc for arm64 (lld-link)
#   ANDROID_NDK_HOME   android: the NDK (else ANDROID_NDK_LATEST_HOME, ANDROID_NDK_ROOT, or the newest under the SDK);
#   ANDROID_API        android: the API level linked against (default 30, the app's minSdk)
#   STILLFAIL_GHOSTTY_VT_DIR  libghostty-vt for this target already at hand (default: `scripts/native.ts path ghostty-vt`)
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$APP_DIR/../.." && pwd)"

[ "$#" -ge 2 ] || { echo "usage: $0 <macos|ios-sim|ios|linux|windows|android> <out_program> [core link args...]" >&2; exit 2; }
PLATFORM="$1"
OUT="$2"
shift 2

STILLFAIL_CORE="${STILLFAIL_CORE:-pion}"
case "$STILLFAIL_CORE" in
  pion)
    HOST_PKG="$APP_DIR/packages/stillfail_host"
    LIB_TAG=""
    # (STILLFAIL_RERECORD=1: the recording app, build-stillfail.sh's)
    if [ "${STILLFAIL_RERECORD:-}" = 1 ]; then HOST_PKG="$APP_DIR/packages/stillfail_host_rerecord"; LIB_TAG="_ui_rerecord"; fi
    CORE_DESC="pion/client-core (STILLFAIL_UI=pion, STILLFAIL_CORE=pion)"
    ;;
  *)
    echo "link-stillfail.sh: STILLFAIL_CORE must be pion, not $STILLFAIL_CORE" >&2
    exit 2
    ;;
esac

mkdir -p "$(dirname "$OUT")" "${STILLFAIL_UI_WORK:-$(dirname "$OUT")}"
WORK="$(CDPATH= cd -- "${STILLFAIL_UI_WORK:-$(dirname "$OUT")}" && pwd)"

PIONC_BIN="${PIONC:-$(command -v pionc || echo "$HOME/.pion/bin/pionc")}"
export PIONC="$PIONC_BIN"
# (the Windows image has python.exe alone, as check-native-host.sh finds)
PY="$(command -v python3 || command -v python || true)"
[ -n "$PY" ] || { echo "link-stillfail.sh: no python3 or python (it reads the packages' [link.<os>])" >&2; exit 1; }

WEAK=""
case "$PLATFORM" in
  macos)
    OS=macos TARGET=arm64_apple
    CC_CMD="xcrun --sdk macosx clang -arch arm64${MACOSX_DEPLOYMENT_TARGET:+ -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET}"
    NM=nm
    # (MetricKit came in macOS 12: weak, so an older macOS the deployment target allows still loads the program)
    WEAK=MetricKit
    ;;
  ios-sim)
    OS=ios TARGET=ios_sim_arm64
    export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
    CC_CMD="xcrun --sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=$IPHONEOS_DEPLOYMENT_TARGET -isysroot $(xcrun --sdk iphonesimulator --show-sdk-path)"
    NM=nm
    ;;
  ios)
    OS=ios TARGET=ios_arm64
    export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-17.0}"
    CC_CMD="xcrun --sdk iphoneos clang -arch arm64 -miphoneos-version-min=$IPHONEOS_DEPLOYMENT_TARGET -isysroot $(xcrun --sdk iphoneos --show-sdk-path)"
    NM=nm
    ;;
  linux)
    OS=linux
    case "$(uname -m)" in aarch64|arm64) TARGET=arm64 ;; *) TARGET=amd64_sysv ;; esac
    CC_CMD="${CC:-cc}"
    NM=nm
    ;;
  windows)
    # MBUI_WIN_ARCH: x64 (default) or arm64, each with a clang that targets that machine's MSVC ABI by itself (the
    # library's own C is compiled by pionc with CC and CXX as they are: build-stillfail.sh)
    case "${MBUI_WIN_ARCH:-x64}" in
      x64) WIN_ARCH=x64 WIN_TRIPLE=x86_64 TARGET=amd64_win ;;
      arm64) WIN_ARCH=arm64 WIN_TRIPLE=aarch64 TARGET=arm64_win ;;
      *) echo "link-stillfail.sh: MBUI_WIN_ARCH is x64 or arm64, not $MBUI_WIN_ARCH" >&2; exit 2 ;;
    esac
    OS=windows
    export CC="${CC:-clang}" CXX="${CXX:-clang++}"
    # (CXX too: pionc compiles invar's C++ host with it, and links with it below; a CC of one machine beside a CXX of
    # another made objects of two machines that lld-link refused only at the end)
    for tool in CC CXX; do
      eval "tool_cmd=\$$tool"
      tool_machine="$("$tool_cmd" -dumpmachine 2>/dev/null | tr -d '\r' || true)"
      case "$tool_machine" in
        "$WIN_TRIPLE"-*-windows-msvc) ;;
        *) echo "link-stillfail.sh: MBUI_WIN_ARCH=$WIN_ARCH links with a clang for $WIN_TRIPLE-pc-windows-msvc, not $tool=$tool_cmd (${tool_machine:-no -dumpmachine})" >&2; exit 2 ;;
      esac
    done
    CC_CMD="$CC"
    NM=llvm-nm
    ;;
  android)
    OS=android TARGET=android_arm64
    NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_ROOT:-}}}"
    if [ -z "$NDK" ]; then
      for cand in "${ANDROID_HOME:-$HOME/Library/Android/sdk}/ndk"/* "$HOME/Android/Sdk/ndk"/*; do
        [ -d "$cand/toolchains/llvm/prebuilt" ] && NDK="$cand"
      done
    fi
    [ -n "$NDK" ] || { echo "link-stillfail.sh: no Android NDK (set ANDROID_NDK_HOME)" >&2; exit 1; }
    export ANDROID_NDK_HOME="$NDK"
    NDK_BIN="$(ls -d "$NDK/toolchains/llvm/prebuilt"/*/bin | head -n 1)"
    CC_CMD="$NDK_BIN/aarch64-linux-android${ANDROID_API:-30}-clang -fPIC"
    NM="$NDK_BIN/llvm-nm"
    ;;
  *) echo "link-stillfail.sh: no platform $PLATFORM" >&2; exit 2 ;;
esac

# libghostty-vt for the target (the app's terminals), before anything is built: a link without it fails at once.
case "$PLATFORM" in
  macos) GVT_TARGET=darwin-arm64 ;;
  ios) GVT_TARGET=ios-arm64 ;;
  ios-sim) GVT_TARGET=ios-sim-arm64 ;;
  linux) case "$TARGET" in arm64) GVT_TARGET=linux-arm64 ;; *) GVT_TARGET=linux-x64 ;; esac ;;
  windows) GVT_TARGET=win32-$WIN_ARCH ;;
  android) GVT_TARGET=android-arm64 ;;
esac
GVT="${STILLFAIL_GHOSTTY_VT_DIR:-}"
[ -n "$GVT" ] || GVT="$(cd "$REPO_ROOT" && node scripts/native.ts path ghostty-vt "$GVT_TARGET" | tr -d '\r')" ||
  { echo "link-stillfail.sh: no libghostty-vt for $GVT_TARGET (scripts/native.ts path ghostty-vt $GVT_TARGET)" >&2; exit 1; }
# (on Windows a path clang and lld-link take whatever form native.ts said it in)
[ "$PLATFORM" != windows ] || ! command -v cygpath > /dev/null 2>&1 || GVT="$(cygpath -m "$GVT")"
case "$PLATFORM" in
  windows) GVT_LIB="$GVT/lib/ghostty-vt.lib" TERM_OBJ="$WORK/terminal_ghostty.obj" ;;
  *) GVT_LIB="$GVT/lib/libghostty-vt.a" TERM_OBJ="$WORK/terminal_ghostty.o" ;;
esac
for f in "$GVT/include/ghostty/vt.h" "$GVT_LIB"; do
  [ -f "$f" ] || { echo "link-stillfail.sh: libghostty-vt for $GVT_TARGET has no $f" >&2; exit 1; }
done

# Pion's runtime, built for this target (and this macOS) from its source when there is one.
# Start compiling it in the background beside build-stillfail.sh and `pionc fetch`
# since pion_rt.c has no dependency on the UI staticlib (~15-25 s saved on Windows).
RT="${PION_RT_LIB:-}"
PID_RT=""
PID_FETCH=""
trap 'kill ${PID_RT:+"$PID_RT"} ${PID_FETCH:+"$PID_FETCH"} 2>/dev/null || true' INT TERM
if [ -z "$RT" ]; then
  PIONC_DIR="$(CDPATH= cd -- "$(dirname "$PIONC_BIN")" && pwd)"
  # (a bootstrapped pionc keeps its libpionrt.a beside it, where a link such as ~/.pion/bin/pionc points)
  PIONC_REAL_DIR="$PIONC_DIR"
  if [ -L "$PIONC_BIN" ]; then
    case "$(readlink "$PIONC_BIN")" in
      /*) PIONC_REAL_DIR="$(dirname "$(readlink "$PIONC_BIN")")" ;;
      *) PIONC_REAL_DIR="$PIONC_DIR/$(dirname "$(readlink "$PIONC_BIN")")" ;;
    esac
  fi
  RT_SRC="${PION_RT_SRC:-$PIONC_DIR/../share/pion/runtime/pion_rt.c}"
  [ -f "$RT_SRC" ] || [ ! -f "$PIONC_REAL_DIR/../share/pion/runtime/pion_rt.c" ] || RT_SRC="$PIONC_REAL_DIR/../share/pion/runtime/pion_rt.c"
  if [ -f "$RT_SRC" ]; then
    case "$PLATFORM" in windows) RT="$WORK/pion_rt.obj" ;; *) RT="$WORK/pion_rt.o" ;; esac
    # -O3, not build-runtime.sh's -O2/-Os: that one holds libpionrt.a under its 64 KB gate, which an app's runtime is not
    # bound by, and the hot paths (RC, allocation, maps, array pushes) carry no PION_MINSIZE to keep them small.
    # shellcheck disable=SC2086 # CC_CMD is a command and its flags
    $CC_CMD -O3 ${PION_RT_CFLAGS:-} -c "$RT_SRC" -o "$RT" > "$WORK/pion_rt.log" 2>&1 &
    PID_RT=$!
  elif [ "$PLATFORM" = macos ] && [ -f "$PIONC_REAL_DIR/libpionrt.a" ]; then
    RT="$PIONC_REAL_DIR/libpionrt.a"
  elif [ "$PLATFORM" = macos ] && [ -f "$PIONC_DIR/../lib/libpionrt.a" ]; then
    RT="$PIONC_DIR/../lib/libpionrt.a"
  else
    echo "link-stillfail.sh: no Pion runtime for $PLATFORM (set PION_RT_SRC to pion_rt.c, or PION_RT_LIB)" >&2
    exit 1
  fi
fi

# The static library.
LIB="${STILLFAIL_UI_LIB:-}"
RC_BUILD=0
if [ -z "$LIB" ]; then
  case "$PLATFORM" in
    windows) LIB="$WORK/libstillfail${LIB_TAG}_win_$WIN_ARCH.a" ;;
    *) LIB="$WORK/libstillfail${LIB_TAG}_$(echo "$PLATFORM" | tr - _).a" ;;
  esac
  STILLFAIL_CORE="$STILLFAIL_CORE" STILLFAIL_STATICLIB=1 sh "$SCRIPT_DIR/build-stillfail.sh" "$PLATFORM" "$LIB" || RC_BUILD=$?
fi
if [ "$RC_BUILD" -ne 0 ]; then
  if [ -n "$PID_RT" ]; then
    wait "$PID_RT" || true
    cat "$WORK/pion_rt.log" >&2
  fi
  exit "$RC_BUILD"
fi

# `pionc fetch pion/app` (overlapped with pion_rt.c above).
FETCH="$WORK/link-fetch.json"
(cd "$REPO_ROOT" && "$PIONC_BIN" fetch pion/app) > "$FETCH" 2> "$WORK/link-fetch.err" &
PID_FETCH=$!
RC_RT=0
if [ -n "$PID_RT" ]; then
  wait "$PID_RT" || RC_RT=$?
  cat "$WORK/pion_rt.log" >&2
fi
RC_FETCH=0
wait "$PID_FETCH" || RC_FETCH=$?
trap - INT TERM
if [ -s "$WORK/link-fetch.err" ]; then
  cat "$WORK/link-fetch.err" >&2
fi
[ "$RC_RT" -eq 0 ] || exit "$RC_RT"
[ "$RC_FETCH" -eq 0 ] || exit "$RC_FETCH"

# The app's terminals: terminal_ghostty.c over term.h's ABI (invar's compat/moonbit.h, at the rev `pionc fetch`
# resolved) and libghostty-vt's headers, given to the link as an object with the library.
HOST_DIR="$("$PY" -c 'import json, sys; print(next(p["dir"] for p in json.load(open(sys.argv[1]))["packages"] if p["name"] == "host"))' "$FETCH" | tr -d '\r')"
[ -f "$HOST_DIR/compat/moonbit.h" ] || { echo "link-stillfail.sh: no compat/moonbit.h in invar's host as pionc fetch resolves it (${HOST_DIR:-none})" >&2; exit 1; }
# shellcheck disable=SC2086 # CC_CMD is a command and its flags
$CC_CMD -O2 -c "$APP_DIR/native/terminal_ghostty.c" -I"$GVT/include" -I"$HOST_DIR/compat" -o "$TERM_OBJ"
set -- "$@" "$TERM_OBJ" "$GVT_LIB"
# (Android: libghostty-vt's names stay the library's own, never exported beside the JNI natives)
[ "$PLATFORM" != android ] || set -- "$@" -Wl,--exclude-libs,libghostty-vt.a

# What the native code takes of the system, one linker argument a line: the `[link]`, `[link.$OS]` and
# `[link.$TARGET]` (pionc's target: `amd64_win` or `arm64_win` for Windows' objects of one machine) of the host package
# and of every package it depends on, in that order, each once (relative objects and search paths are their package's).
cat << 'PY' > "$WORK/link-sys-args.py"
import json, os, re, sys

fetch, root, os_name, target, weak = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5].split()


def strings(v):
    return [re.sub(r'\\(.)', r'\1', s) for s in re.findall(r'"((?:[^"\\]|\\.)*)"', v)]


def balanced(v):
    bare = re.sub(r'"(?:[^"\\]|\\.)*"', '""', v)
    return bare.count('[') == bare.count(']') and bare.count('{') == bare.count('}')


def toml(path):
    """The sections of a pion.toml as {section: {key: raw value}} (what pionc's manifest reader takes of them)."""
    secs, cur, key, buf = {}, '', None, None
    with open(path, encoding='utf-8') as f:
        for raw in f:
            line = re.sub(r'^((?:[^"#]|"(?:[^"\\]|\\.)*")*)#.*$', r'\1', raw.rstrip('\n')).strip()
            if buf is not None:
                buf += ' ' + line
                if balanced(buf):
                    secs[cur][key], buf = buf, None
                continue
            if not line:
                continue
            m = re.match(r'^\[([^\]]+)\]$', line)
            if m:
                cur = m.group(1).strip()
                secs.setdefault(cur, {})
                continue
            k, _, v = line.partition('=')
            k, v = k.strip().strip('"'), v.strip()
            secs.setdefault(cur, {})
            if balanced(v):
                secs[cur][k] = v
            else:
                key, buf = k, v
    return secs


# (a name can be two packages' (invar's utf16 over pion-packages' utf16, the one it takes as `utf16_pkg`): each kept)
by_name = {}
with open(fetch, encoding='utf-8') as f:
    for p in json.load(f)['packages']:
        by_name.setdefault(p['name'], []).append(os.path.realpath(p['dir']))

out, seen_args, seen_dirs, order = [], set(), set(), []


def visit(d):
    d = os.path.realpath(d)
    if d in seen_dirs:
        return
    seen_dirs.add(d)
    order.append(d)
    secs = toml(os.path.join(d, 'pion.toml'))
    deps = list(secs.get('dependencies', {}).items())
    # (a `[dependencies.<name>]` table says the same as `<name> = { ... }` under `[dependencies]`)
    for sec, kv in secs.items():
        if sec.startswith('dependencies.'):
            deps.append((sec[len('dependencies.'):].strip().strip('"'), ' '.join('%s = %s' % kv_ for kv_ in kv.items())))
    for name, v in deps:
        m = re.search(r'\bpath\s*=\s*"([^"]*)"', v)
        if m:
            visit(os.path.join(d, m.group(1)))
        else:
            # (a dependency named otherwise than its package (`x = { package = "y", ... }`) is package y; of two of that
            # name, the one other than the package asking it, and of those the one at the subdir it names)
            pm = re.search(r'\bpackage\s*=\s*"([^"]*)"', v)
            want = pm.group(1) if pm else name
            dirs = [x for x in by_name.get(want, []) if x != os.path.realpath(d)]
            sm = re.search(r'\bsubdir\s*=\s*"([^"]*)"', v)
            if sm:
                sub = os.path.normpath(sm.group(1).strip('/'))
                dirs = [x for x in dirs if x.endswith(os.sep + sub)] or dirs
            if dirs:
                visit(dirs[0])
                continue
            sys.exit('link-stillfail.sh: %s depends on %s, which `pionc fetch pion/app` does not resolve' % (d, name))


def add(*args):
    if args and args not in seen_args:
        seen_args.add(args)
        out.extend(args)


visit(root)
# (as pionc merges them: `[link]`, then `[link.<os>]`, then `[link.<target>]`)
links = [(d, sec, toml(os.path.join(d, 'pion.toml')).get(sec, {}))
         for d in order for sec in ('link', 'link.' + os_name, 'link.' + target)]
for d, sec, link in links:
    for k in ('search_paths', 'search_path'):
        for p in strings(link.get(k, '')):
            add('-L' + os.path.normpath(os.path.join(d, p)))
    for k in ('objects', 'object'):
        for p in strings(link.get(k, '')):
            path = os.path.normpath(os.path.join(d, p))
            if not os.path.isfile(path):
                hint = ' (fetch-webview2.sh in that checkout fetches it)' if 'webview2' in p.lower() else ''
                sys.exit('link-stillfail.sh: %s/pion.toml [%s] names %s, which is not there%s'
                         % (d, sec, path, hint))
            add(path)
    for k in ('frameworks', 'framework'):
        for fw in strings(link.get(k, '')):
            add('-weak_framework' if fw in weak else '-framework', fw)
    for k in ('libs', 'lib'):
        for lib in strings(link.get(k, '')):
            add('-l' + lib)
    for k in ('rpaths', 'rpath'):
        for p in strings(link.get(k, '')):
            add('-Wl,-rpath,' + p)
    # (the flags of a package go in whole, never one word at a time: `-Xlinker a -Xlinker b` keeps its pairs)
    add(*strings(link.get('flags', '')))
for a in out:
    print(a)
PY
SYS_ARGS="$("$PY" "$WORK/link-sys-args.py" "$FETCH" "$HOST_PKG" "$OS" "$TARGET" "$WEAK" | tr -d '\r')"
[ -n "$SYS_ARGS" ] || {
  echo "link-stillfail.sh: no system libraries for $PLATFORM: none of [link], [link.$OS] or [link.$TARGET] of $HOST_PKG or the packages it depends on names any (pionc fetch pion/app said: $FETCH)" >&2
  exit 1
}
# (appended to the core's arguments, one word each, as the linker takes them after the core's)
while IFS= read -r a; do
  set -- "$@" "$a"
done << EOF
$SYS_ARGS
EOF
echo "link-stillfail.sh: [link], [link.$OS] and [link.$TARGET] of $(basename "$HOST_PKG"): $(printf '%s' "$SYS_ARGS" | tr '\n' ' ')"

case "$PLATFORM" in
  macos|ios-sim|ios)
    # shellcheck disable=SC2086 # CC_CMD is a command and its flags
    $CC_CMD -o "$OUT" "$LIB" "$RT" "$@" -Wl,-dead_strip
    ;;
  linux)
    # (GNU ld reads archives once in order: the core's parts call back into the UI's library, mb_post)
    # shellcheck disable=SC2086
    $CC_CMD -o "$OUT" -Wl,--start-group "$LIB" "$RT" "$@" -Wl,--end-group -Wl,--gc-sections
    ;;
  windows)
    "$CXX" -fuse-ld=lld -o "$OUT" "$RT" "$LIB" "$@" -Wl,/STACK:16777216
    ;;
  android)
    # (core_runtime's initializer named as stillfail_host_android.c calls it, core-init-sym.sh)
    set -- "$@" "$(sh "$SCRIPT_DIR/core-init-sym.sh" "$NM" "$LIB")"
    # The JNI library whole (invar's android_host.c's Java_dev_invar_* are reached only from Java), bound to its own
    # definitions (QBE addresses Pion's own globals PC-relatively), with no symbol left for the loader to find.
    # shellcheck disable=SC2086
    $CC_CMD -shared -o "$OUT" -Wl,-soname,"$(basename "$OUT")" -Wl,-Bsymbolic -Wl,--no-undefined -Wl,--gc-sections \
      -Wl,--whole-archive "$LIB" -Wl,--no-whole-archive "$RT" "$@"
    "$NM" -D --defined-only "$OUT" | awk '{print $NF}' > "$WORK/dynsym.txt"
    # (CoreHost's and AdbCore's natives too: a push's core, the core started ahead, 共享调试's own client)
    jni="JNI_OnLoad Java_dev_invar_Native_start invar_main Java_dev_mbui_CoreHost_startAlone Java_dev_mbui_CoreHost_stopAlone \
Java_dev_mbui_CoreHost_acquireAlone Java_dev_mbui_CoreHost_releaseAlone \
Java_dev_mbui_CoreHost_running Java_dev_mbui_AdbCore_send"
    for sym in $jni; do
      grep -qx "$sym" "$WORK/dynsym.txt" || { echo "link-stillfail.sh: $OUT does not export $sym" >&2; exit 1; }
    done
    # (an allocator of its own, linked in, stays its own: the rest of the process keeps the system's)
    if grep -E '^(malloc|free|calloc|realloc|posix_memalign|aligned_alloc|mi_.*)$' "$WORK/dynsym.txt"; then
      echo "link-stillfail.sh: $OUT exports an allocator (above)" >&2
      exit 1
    fi
    ;;
esac
# The program's terminals are libghostty-vt's: its mb_host_term_open terminal_ghostty.c's (a strong definition, never
# term.h's weak one) calling into the library linked in (Windows: imported from ghostty-vt.dll).
case "$PLATFORM" in
  macos|ios-sim|ios)
    nm -m "$OUT" > "$WORK/term-syms.txt"
    grep -E ' external _mb_host_term_open$' "$WORK/term-syms.txt" | grep -qv weak &&
      grep -qE ' _ghostty_terminal_new$' "$WORK/term-syms.txt" ||
      { echo "link-stillfail.sh: $OUT keeps no terminal of libghostty-vt (mb_host_term_open, ghostty_terminal_new)" >&2; exit 1; }
    ;;
  linux|android)
    "$NM" "$OUT" > "$WORK/term-syms.txt"
    grep -qE ' T mb_host_term_open$' "$WORK/term-syms.txt" && grep -qE ' [Tt] ghostty_terminal_new$' "$WORK/term-syms.txt" ||
      { echo "link-stillfail.sh: $OUT keeps no terminal of libghostty-vt (mb_host_term_open, ghostty_terminal_new)" >&2; exit 1; }
    ;;
  windows)
    # (a PE keeps no symbol table: what it imports says it)
    # (LLVM's, on the PATH or beside the clang that linked it)
    READOBJ="$(command -v llvm-readobj || echo "$(dirname "$(command -v "$CC")")/llvm-readobj")"
    "$READOBJ" --coff-imports "$OUT" > "$WORK/term-imports.txt"
    tr -d '\r' < "$WORK/term-imports.txt" | grep -qi 'Name: ghostty-vt.dll' &&
      tr -d '\r' < "$WORK/term-imports.txt" | grep -q 'Symbol: ghostty_terminal_new ' ||
      { echo "link-stillfail.sh: $OUT imports no ghostty_terminal_new from ghostty-vt.dll" >&2; exit 1; }
    ;;
esac
echo "Linked the pure-Pion $PLATFORM app with $CORE_DESC: $OUT ($(wc -c < "$OUT" | tr -d ' ') B)"
