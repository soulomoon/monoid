#!/bin/sh
# Build and run the pure-Pion + Invar offscreen Metal / Linux PNG & 60fps MP4
# renderer (`pion/app/packages/sffilm`, zero MoonBit, zero Hermes).
#
# Usage:
#   sh pion/app/scripts/film.sh --build-only
#   MBUI_PICTURE=<out.png> [MBUI_FIXTURE=...] [MBUI_WIN=390x844] [MBUI_DARK=1] [MBUI_FILM_FONT_SCALE=1.3] sh pion/app/scripts/film.sh
#   MBUI_FILM=<out.mp4> MBUI_FILM_DRIVE=<script.drive> [MBUI_WIN=390x844] sh pion/app/scripts/film.sh
#
# Examples:
#   MBUI_PICTURE=out.png MBUI_WIN=390x844 sh pion/app/scripts/film.sh
#   MBUI_PICTURE=out-dark.png MBUI_WIN=390x844 MBUI_DARK=1 sh pion/app/scripts/film.sh
#   MBUI_FILM=out.mp4 MBUI_FILM_DRIVE=<a .drive> MBUI_WIN=390x844 sh pion/app/scripts/film.sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
BUILD_MODE="${BUILD_MODE:---release}"
BIN="${SFFILM_BIN:-$APP_DIR/out/sffilm}"

find_pionc() {
  if [ -n "${PIONC:-}" ]; then
    printf '%s\n' "$PIONC"
  elif command -v pionc >/dev/null 2>&1; then
    command -v pionc
  elif [ -x "$HOME/.pion/bin/pionc" ]; then
    printf '%s\n' "$HOME/.pion/bin/pionc"
  else
    echo "film.sh: pionc not found (set PIONC)" >&2
    exit 1
  fi
}

PIONC_BIN="$(find_pionc)"
mkdir -p "$(dirname "$BIN")"
"$PIONC_BIN" build "$BUILD_MODE" "$APP_DIR/packages/sffilm" -o "$BIN"

if [ "${1:-}" = "--build-only" ]; then
  echo "Built pure-Pion sffilm: $BIN"
  exit 0
fi

exec "$BIN" "$@"
