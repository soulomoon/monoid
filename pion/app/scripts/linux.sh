#!/bin/bash
# The Linux app: the pure-Pion UI (pion/app/packages/stillfail_host_ts) on still.fail's core in Hermes
# (client/hermes-host/linux_core.c over the engine and the shell prebuilt for Linux, this checkout's scripts/native.ts
# parts `engine` and `shell`, linux-x64 or linux-arm64, this machine's: from the release native-artifacts, or built
# here; the desktop's Secret Service through libsecret), linked by link-stillfail-ts.sh into out/pion-ui/linux/stillfail
# with the engine's libraries, the shell and the core's bytecode (scripts/core.sh hermes, with the engine's own hermesc)
# beside it, found there as it loads ($ORIGIN): what preview.yml's linux job tars with its installer (beta.sh linux).
#   scripts/linux.sh [build]                   the app, the core's bytecode made first (MBUI_LINUX_CORE=0: not)
#   scripts/linux.sh run | core | put          run it; the core's bytecode alone; the libraries and bytecode put beside it
# STILLFAIL_CORE=pion (opt-in; ts, the Hermes core above, is what ships): the app on pion/client-core's core instead
# (packages/stillfail_host, link-stillfail.sh linux) into out/pion-ui/linux-pion/stillfail with the shell alone beside
# it: no core.hbc, no engine, no Hermes, held to that by check-zero-hermes.sh. Its files where linux_core.c keeps the
# Hermes core's (stillfail_host_glue.c, core_data_dir.h). `core` has nothing to make for it.
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$AD/env.sh"
STILLFAIL_CORE=${STILLFAIL_CORE:-ts}
case $STILLFAIL_CORE in ts | pion) ;; *) echo "linux.sh: STILLFAIL_CORE is ts or pion, not $STILLFAIL_CORE" >&2; exit 1 ;; esac
t=linux-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
[ "$STILLFAIL_CORE" = pion ] || engine=$(cd "$SF_SRC" && node scripts/native.ts path engine $t) || exit 1
shell=$(cd "$SF_SRC" && node scripts/native.ts path shell $t) || exit 1
dir=$A/out/pion-ui/linux
core() { HERMESC="$engine/hermesc" bash "$AD/core.sh" hermes; }
if [ "$STILLFAIL_CORE" = pion ]; then
  dir=$A/out/pion-ui/linux-pion
  case ${1:-build} in
    build)
      # (made anew: nothing of a build before left beside it)
      rm -rf "$dir" && mkdir -p "$dir"
      STILLFAIL_CORE=pion sh "$A/scripts/link-stillfail.sh" linux "$dir/stillfail" -L"$shell" -lstillfail_shell \
        '-Wl,-rpath,$ORIGIN' || exit 1
      cp "$shell/libstillfail_shell.so" "$dir/" || exit 1
      sh "$AD/check-zero-hermes.sh" linux "$dir" "$dir/stillfail" "$dir/libstillfail_shell.so" || exit 1
      ls -la "$dir" ;;
    run) cd "$dir" && exec ./stillfail ;;
    core) echo "linux.sh: the Pion core has no bytecode to make (STILLFAIL_CORE=pion)" ;;
    put)
      cp "$shell/libstillfail_shell.so" "$dir/" || exit 1
      sh "$AD/check-zero-hermes.sh" linux "$dir" "$dir/stillfail" "$dir/libstillfail_shell.so" || exit 1
      ls -la "$dir" ;;
    *) echo "linux.sh: build, run, core or put, not $1" >&2; exit 1 ;;
  esac
  exit 0
fi
case ${1:-build} in
  build)
    [ "${MBUI_LINUX_CORE:-1}" = 0 ] || core || exit 1
    mkdir -p "$dir"
    # shellcheck disable=SC2046 # pkg-config's flags, each a word
    ${CC:-cc} -O2 -c "$HERMES_HOST/linux_core.c" -I"$HERMES_HOST" -I"$HERMES_HOST/engine" $(pkg-config --cflags libsecret-1) \
      -o "$dir/linux_core.o" || exit 1
    # shellcheck disable=SC2046
    sh "$A/scripts/link-stillfail-ts.sh" linux "$dir/stillfail" "$dir/linux_core.o" \
      -L"$engine" -L"$shell" -lstillfail_engine -lstillfail_shell $(pkg-config --libs libsecret-1) \
      '-Wl,-rpath,$ORIGIN' || exit 1
    # (the engine's libraries, ICU's it carries, and the shell, found beside the program as it loads)
    cp "$engine"/lib*.so* "$shell/libstillfail_shell.so" "$dir/" || exit 1
    [ "${MBUI_LINUX_CORE:-1}" = 0 ] || cp "$A/out/core/core.hbc" "$dir/" || exit 1
    ls -la "$dir" ;;
  run) cd "$dir" && exec ./stillfail ;;
  core) core ;;
  put)
    cp "$engine"/lib*.so* "$shell/libstillfail_shell.so" "$A/out/core/core.hbc" "$dir/" || exit 1
    ls -la "$dir" ;;
  *) echo "linux.sh: build, run, core or put, not $1" >&2; exit 1 ;;
esac
