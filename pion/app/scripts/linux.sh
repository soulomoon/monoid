#!/bin/bash
# The Linux app: the pure-Pion UI on the pure-Pion core (pion/app/packages/stillfail_host, STILLFAIL_CORE=pion), linked
# by link-stillfail.sh linux into out/pion-ui/linux/stillfail with the shell prebuilt for Linux (this checkout's
# scripts/native.ts part `shell`, linux-x64 or linux-arm64, this machine's: from the release native-artifacts, or built
# here) beside it, found there as it loads ($ORIGIN): no core.hbc, no engine, nothing of Hermes, held to that by
# check-zero-hermes.sh. What preview.yml's linux job tars with its installer (beta.sh linux). Its files where the Hermes
# core kept its own (stillfail_host_glue.c, core_data_dir.h), so an installed app's stay where they were.
#   scripts/linux.sh [build]       the app
#   scripts/linux.sh run | put     run it; the shell put beside it
# STILLFAIL_RERECORD=1: the app scripts/rerecord.sh records traces with (packages/stillfail_host_rerecord: scripted
# runs opted into) into out/pion-ui/linux-rerecord, never one a release ships.
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$AD/env.sh"
STILLFAIL_CORE=${STILLFAIL_CORE:-pion}
[ "$STILLFAIL_CORE" = pion ] || { echo "linux.sh: STILLFAIL_CORE is pion alone, not $STILLFAIL_CORE" >&2; exit 1; }
t=linux-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
shell=$(cd "$SF_SRC" && node scripts/native.ts path shell $t) || exit 1
dir=$A/out/pion-ui/linux
[ "${STILLFAIL_RERECORD:-}" != 1 ] || dir=$A/out/pion-ui/linux-rerecord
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
  put)
    cp "$shell/libstillfail_shell.so" "$dir/" || exit 1
    sh "$AD/check-zero-hermes.sh" linux "$dir" "$dir/stillfail" "$dir/libstillfail_shell.so" || exit 1
    ls -la "$dir" ;;
  *) echo "linux.sh: build, run or put, not $1" >&2; exit 1 ;;
esac
