#!/bin/bash
# Windows' C compiler for what win.sh compiles with MSVC's tools: Visual Studio's clang-cl when installed (MBC_REAL_CC;
# faster than cl on the runner), an explicit MBC_REAL_CC and machines without it left alone.
if [ -z "${MBC_REAL_CC:-}" ] && [ -n "${llvmX64:-}" ] && [ -f "$(cygpath -u "$llvmX64")/clang-cl.exe" ]; then
  export MBC_REAL_CC="$llvmX64\\clang-cl.exe"
fi
case "${MBC_REAL_CC:-}" in
  *clang-cl|*clang-cl.exe)
    # This may be sourced by the release workflow as well as win.sh when it builds an older, reviewed revision.
    # MoonBit invokes the cl.exe shim with MSVC flags only; clang-cl does not default to MSVC's wrapping signed
    # arithmetic or no-TBAA aliasing (unlike moon on macOS/Linux, which passes -fwrapv -fno-strict-aliasing).
    # Without -fwrapv, wrapping Int arithmetic (e.g. demo/main.mbt's LCG) triggers signed-overflow UB in /O2.
    # MoonBit's runtime also passes int32_t * for DWORD *.
    for f in /clang:-fwrapv /clang:-fno-strict-aliasing /clang:-Wno-error=incompatible-pointer-types; do
      case " ${CL:-} " in
        *" $f "*) ;;
        *) export CL="$f ${CL:-}" ;;
      esac
    done ;;
esac
# arm64_env: MSVC's environment turned to ARM64's for clang-cl (MBC_REAL_CC above): LIB's x64 directories ARM64's,
# clang-cl's target aarch64-pc-windows-msvc (win.sh's installer program and launcher stub for MBUI_WIN_ARCH=arm64)
arm64_env() {
  case "${MBC_REAL_CC:-}" in
    *clang-cl|*clang-cl.exe) ;;
    *) echo "win.sh: MBUI_WIN_ARCH=arm64 builds with clang-cl (MBC_REAL_CC: Visual Studio's LLVM), not ${MBC_REAL_CC:-cl}" >&2; exit 1 ;;
  esac
  local d out="" IFS=';'
  for d in ${LIB:-}; do
    case "$d" in
      *\\x64|*\\X64)
        d="${d%[xX]64}arm64"
        [ -d "$(cygpath -u "$d")" ] || continue ;;
    esac
    out="${out:+$out;}$d"
  done
  case "$out" in *\\[Mm][Ss][Vv][Cc]\\*\\lib\\arm64*) ;; *) echo "win.sh: no MSVC ARM64 libraries in LIB ($out): Visual Studio's ARM64 build tools" >&2; exit 1 ;; esac
  export LIB="$out"
  case " ${CL:-} " in *" --target=aarch64-pc-windows-msvc "*) ;; *) export CL="--target=aarch64-pc-windows-msvc ${CL:-}" ;; esac
  echo "win.sh: ARM64 (clang-cl --target=aarch64-pc-windows-msvc), LIB $LIB"
}
