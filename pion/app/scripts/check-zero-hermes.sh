#!/bin/sh
# The gate of an app built on the Pion core (STILLFAIL_CORE=pion): nothing of the Hermes core in what ships.
#   sh pion/app/scripts/check-zero-hermes.sh <macos|ios|linux|windows> <dir> <program>...
# Fails where <dir> (the app's directory or bundle, whole) holds Hermes or the TypeScript core's parts by name
# (`*hermes*`, `core.hbc`, `*stillfail_engine*`, `libmbui_core*`, `fbjni`, `jsi`), or where a program (each program and
# library given: every one the app ships) links or names them: a library it loads (otool -L, readelf's NEEDED, a PE's
# imported DLLs) or a symbol it defines or asks for (`sf_engine_*`, the engine's; `hermes`, `facebook`, `jsi::`; nm,
# and `nm -D` too on Linux; a PE's imports alone, as it has no symbol table). Fail-closed: a program missing or empty, a tool
# missing, or one that cannot read a program fails it as an offence would. Every offence is said before it fails.
# NM / OTOOL / OBJDUMP / READELF name the tools (default: the system's, else LLVM's on PATH).
set -eu
[ "$#" -ge 3 ] || { echo "usage: $0 <macos|ios|linux|windows> <dir> <program>..." >&2; exit 2; }
PLATFORM=$1 DIR=$2
shift 2
case "$PLATFORM" in macos | ios | linux | windows) ;; *) echo "check-zero-hermes.sh: no platform $PLATFORM" >&2; exit 2 ;; esac
[ -d "$DIR" ] || { echo "check-zero-hermes.sh: no $DIR" >&2; exit 1; }
tool() { for t in "$@"; do command -v "$t" > /dev/null 2>&1 && { echo "$t"; return 0; }; done; return 1; }
say() { echo "check-zero-hermes.sh: $*" >&2; bad=1; }
bad=0
# (a tool not found is none: running it fails, and every program it should have read with it, as one it could not read)
NM_TOOL=
case "$PLATFORM" in
  macos | ios) DEP_TOOL=${OTOOL:-$(tool otool || true)} NM_TOOL=${NM:-$(tool nm llvm-nm || true)} ;;
  linux) DEP_TOOL=${READELF:-$(tool readelf llvm-readelf || true)} NM_TOOL=${NM:-$(tool nm llvm-nm || true)} ;;
  windows) DEP_TOOL=$(tool dumpbin.exe || true)
    [ -n "$DEP_TOOL" ] || DEP_TOOL=${OBJDUMP:-$(tool llvm-objdump objdump || true)} ;;
esac
files=$(find "$DIR" \( -iname '*hermes*' -o -name 'core.hbc' -o -iname '*stillfail_engine*' -o -name 'libmbui_core*' \
  -o -iname '*fbjni*' -o -iname 'libjsi*' \) -print)
[ -z "$files" ] || say "ships $(printf '%s' "$files" | tr '\n' ' ')"
for p in "$@"; do
  if [ ! -f "$p" ] || [ ! -s "$p" ]; then
    say "no program, or an empty one, at $p"
    continue
  fi
  # (each tool's words kept whole and its end looked at: a pipe would take a tool that could not read it as clean)
  case "$PLATFORM" in
    macos | ios) libs=$("$DEP_TOOL" -L "$p" 2>&1) || { say "otool cannot read $p: $libs"; continue; }
      # (otool says so, ending 0 or not, of a file that is no object)
      case "$libs" in *"is not an object file"*) say "otool cannot read $p: $libs"; continue ;; esac
      libs=$(printf '%s\n' "$libs" | tail -n +2) ;;
    linux) libs=$("$DEP_TOOL" -d "$p" 2>&1) || { say "readelf cannot read $p: $libs"; continue; } ;;
    windows)
      case "$DEP_TOOL" in
        *dumpbin*) libs=$("$DEP_TOOL" -nologo -dependents "$(cygpath -w "$p")" 2>&1) || { say "dumpbin cannot read $p: $libs"; continue; } ;;
        *) libs=$("$DEP_TOOL" -p "$p" 2>&1) || { say "objdump cannot read $p: $libs"; continue; } ;;
      esac ;;
  esac
  hits=$(printf '%s\n' "$libs" | grep -Ei 'hermes|stillfail_engine|mbui_core|fbjni|libjsi|c\+\+_shared' || true)
  [ -z "$hits" ] || say "$(basename "$p") loads $(printf '%s' "$hits" | tr '\n' ' ')"
  # (a PE has no symbol table: its imports above say what it links)
  [ "$PLATFORM" != windows ] || continue
  # (its own symbol table, what a program linked statically names; on Linux its dynamic one too, all a stripped
  # program keeps: nm says "no symbols" of a stripped one's own and ends 0, GNU's and LLVM's alike)
  syms=$("$NM_TOOL" "$p" 2>&1) || { say "nm cannot read $p: $syms"; continue; }
  if [ "$PLATFORM" = linux ]; then
    dyn=$("$NM_TOOL" -D "$p" 2>&1) || { say "nm -D cannot read $p: $dyn"; continue; }
    syms="$syms
$dyn"
  fi
  hits=$(printf '%s\n' "$syms" | awk '{print $NF}' | grep -E '(^|_)sf_engine_|[Hh]ermes|facebook|jsi::' | head -20 || true)
  [ -z "$hits" ] || say "$(basename "$p") names $(printf '%s' "$hits" | tr '\n' ' ')"
done
[ "$bad" = 0 ] || { echo "check-zero-hermes.sh: $DIR is no app on the Pion core alone (STILLFAIL_CORE=pion)" >&2; exit 1; }
echo "check-zero-hermes.sh: $DIR: no Hermes, no core.hbc, no engine ($# programs: $(for p in "$@"; do printf '%s ' "$(basename "$p")"; done))"
