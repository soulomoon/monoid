#!/bin/sh
# The name pionc gave `core_runtime`'s package initializer in a library of the Pion core's app (STILLFAIL_CORE=pion),
# as the link's flag that names it `stillfail_core_runtime_init_consts`, which the Android host calls to set the core's
# constants before the app's entry does (packages/stillfail_host/native/stillfail_host_android.c):
#   sh pion/app/scripts/core-init-sym.sh <nm> <library>   ->   -Wl,--defsym,stillfail_core_runtime_init_consts=<name>
# pionc names it after the package and, in a workspace's build, a hash of where it is
# (`pion_pkg_0L25_core_uruntime_u_u<8 hex>_init_consts`; `pion_pkg_0L13_core_uruntime_init_consts` alone): exactly
# one such definition, or none is said and it fails.
set -eu
[ "$#" = 2 ] || { echo "usage: $0 <nm> <library>" >&2; exit 2; }
syms=$("$1" "$2" 2> /dev/null | awk '$2 == "T" { print $3 }' | sed 's/^_//' \
  | grep -E '^pion_pkg_0L[0-9]+_core_uruntime(_u_u[0-9a-f]{8})?_init_consts$' | sort -u || true)
[ -n "$syms" ] && [ "$(printf '%s\n' "$syms" | wc -l | tr -d ' ')" = 1 ] || {
  echo "core-init-sym.sh: $2 defines ${syms:-no} core_runtime initializer${syms:+s} (one is needed)" >&2
  exit 1
}
echo "-Wl,--defsym,stillfail_core_runtime_init_consts=$syms"
