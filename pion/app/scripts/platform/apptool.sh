# Sourced by apk and chk (D: this directory, set first): apptool NAME builds pion/tools/apptools' package NAME for this
# machine, with the pionc of pion/app/TOOLCHAIN ($PIONC when set, else pion/station/scripts/ensure-pionc.sh's), only when
# none is built from these very sources (by content: the workspace's files and the pin); B its program. Kept in
# $APPTOOLS_CACHE (default ~/.cache/stillfail-apptools), a directory a build: CI keeps it by `apptool_key` (cache-prune.yml).
R=$(cd "$D/../../../.." && pwd)
W=$R/pion/tools/apptools
apptool_key() {
  (cd "$R" && { find pion/tools/apptools -type f ! -name '.*' | LC_ALL=C sort | xargs cat; cat pion/app/TOOLCHAIN; } | cksum | tr ' ' -)
}
apptool() {
  key=$(apptool_key) || return 1
  dir=${APPTOOLS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-apptools}/$1-$key
  B=$dir/$1
  [ ! -x "$B" ] || return 0
  pionc=${PIONC:-}
  if [ -z "$pionc" ]; then
    pionc=$(PION_TOOLCHAIN_FILE="$R/pion/app/TOOLCHAIN" sh "$R/pion/station/scripts/ensure-pionc.sh" --print-path) || {
      echo "$1: no pionc at pion/app/TOOLCHAIN (pion/station/scripts/ensure-pionc.sh)" >&2
      return 1
    }
  fi
  # (built beside, then moved into place: two builds at once each leave a whole program)
  tmp=$dir.tmp.$$
  mkdir -p "$tmp" || return 1
  if ! "$pionc" build --release --locked -p "$1" -o "$tmp/$1" "$W" >&2; then
    rm -rf "$tmp"
    echo "$1: pion/tools/apptools did not build" >&2
    return 1
  fi
  mkdir -p "$dir" && mv -f "$tmp/$1" "$B" && rm -rf "$tmp"
}
