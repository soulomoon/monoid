# Sourceable POSIX helper: on Windows runner images without unzip.exe (e.g. GitHub
# windows-2025/2022 images from 20261207+), installs a minimal Python-backed `unzip`
# shim into $RUNNER_TEMP/shim, prepends it to PATH for the current step, and appends
# it to $GITHUB_PATH for subsequent steps. No-op when `unzip` is already available
# unless ENSURE_WIN_UNZIP_FORCE=1 (with optional ENSURE_WIN_UNZIP_DIR and
# ENSURE_WIN_UNZIP_NO_GITHUB_PATH=1 for isolated self-tests).
# Sets ENSURE_WIN_UNZIP_INSTALLED=1 if the shim was installed, else 0.
ENSURE_WIN_UNZIP_INSTALLED=0
if [ "${ENSURE_WIN_UNZIP_FORCE:-0}" = "1" ] || ! command -v unzip >/dev/null 2>&1; then
  if [ -n "${ENSURE_WIN_UNZIP_DIR:-}" ]; then
    _ensure_unzip_shim="$ENSURE_WIN_UNZIP_DIR"
  elif command -v cygpath >/dev/null 2>&1; then
    _ensure_unzip_shim="$(cygpath -u "${RUNNER_TEMP:-/tmp}")/shim"
  else
    _ensure_unzip_shim="${RUNNER_TEMP:-/tmp}/shim"
  fi
  mkdir -p "$_ensure_unzip_shim"
  cat > "$_ensure_unzip_shim/unzip" <<'__ENSURE_WIN_UNZIP_EOF__'
#!/bin/sh
set -eu
dest="."
zipfile=""
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -d)
      [ $# -ge 2 ] || { echo "unzip shim: -d requires a directory" >&2; exit 2; }
      dest="$2"
      shift 2
      ;;
    -*)
      # Accept -q, -o, and combined short flags made solely of q/o (e.g. -qo, -oq).
      # Fail closed on -n (zipfile always overwrites), listing (-Z/-l/-t), -p, or unknown flags.
      _flags="${1#-}"
      if [ -z "$_flags" ]; then
        echo "unzip shim: unsupported option $1" >&2
        exit 2
      fi
      case "$_flags" in
        *[!qo]*)
          echo "unzip shim: unsupported option $1" >&2
          exit 2
          ;;
      esac
      shift
      ;;
    *)
      if [ -z "$zipfile" ]; then
        zipfile="$1"
        shift
      else
        echo "unzip shim: member filters are unsupported ($1)" >&2
        exit 2
      fi
      ;;
  esac
done
if [ -z "$zipfile" ] && [ $# -gt 0 ]; then
  zipfile="$1"
  shift
fi
if [ $# -gt 0 ]; then
  echo "unzip shim: member filters are unsupported ($1)" >&2
  exit 2
fi
[ -n "$zipfile" ] || { echo "unzip shim: missing archive path" >&2; exit 2; }
PY="$(command -v python || command -v python3 || true)"
[ -n "$PY" ] || { echo "unzip shim: python not found" >&2; exit 1; }
exec "$PY" -m zipfile -e "$zipfile" "$dest"
__ENSURE_WIN_UNZIP_EOF__
  chmod +x "$_ensure_unzip_shim/unzip"
  if [ "${ENSURE_WIN_UNZIP_NO_GITHUB_PATH:-0}" != "1" ] && [ -n "${GITHUB_PATH:-}" ]; then
    if command -v cygpath >/dev/null 2>&1; then
      cygpath -w "$_ensure_unzip_shim" >> "$GITHUB_PATH"
    else
      printf '%s\n' "$_ensure_unzip_shim" >> "$GITHUB_PATH"
    fi
  fi
  if [ "${ENSURE_WIN_UNZIP_NO_GITHUB_PATH:-0}" != "1" ]; then
    export PATH="$_ensure_unzip_shim:$PATH"
  fi
  ENSURE_WIN_UNZIP_INSTALLED=1
  unset _ensure_unzip_shim
fi
