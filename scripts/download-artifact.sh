#!/bin/bash
# A run's artifact(s), unzipped into a directory whole or not at all: what mbui-size's jobs measure and what branch
# jobs take from .github/actions/natives. actions/download-artifact can end 0 with half of a zip on disk (mbui-size
# 43955196994's idle, 2026-11-16, on Node 24) or hang for 180 s after "Download artifact has finished successfully" on
# a retried blob socket (@actions/http-client's 3 * 60000 ms socket timeout left ref'd on Node 24: pipeline
# 46631707989's check-station (0)/(4) and mac-build, 2026-12-01). Here each zip is checked by its size and digest
# before anything is unzipped, a cut download is resumed from where it was cut (Range), and DEST is moved into place
# only after every matched artifact passed.
#   bash scripts/download-artifact.sh [--optional] RUN_ID NAME DEST
#   bash scripts/download-artifact.sh [--optional] [--allow-empty] --merge RUN_ID DEST PATTERN [PATTERN...]
# GITHUB_REPOSITORY (owner/name), GH_TOKEN or GITHUB_TOKEN, GITHUB_API_URL (https://api.github.com by default; the test
# points it at a server of its own). Three tries each of the list and of each download; what still fails leaves no
# DEST, and exits 1, or with --optional says a warning and exits 0. With --merge --allow-empty, 0 matching artifacts
# creates an empty DEST and exits 0 without a warning (still failing if listing or a matched download fails).
set -u
set -o pipefail
usage="usage: download-artifact.sh [--optional] RUN_ID NAME DEST | download-artifact.sh [--optional] [--allow-empty] --merge RUN_ID DEST PATTERN [PATTERN...]"
optional=
allow_empty=
merge=
while [ $# -gt 0 ]; do
  case $1 in
    --optional) optional=1; shift ;;
    --allow-empty) allow_empty=1; shift ;;
    --merge) merge=1; shift ;;
    --) shift; break ;;
    -*) echo "$usage" >&2; exit 2 ;;
    *) break ;;
  esac
done
if [ -n "$merge" ]; then
  [ $# -ge 3 ] || { echo "$usage" >&2; exit 2; }
  run=${1:?$usage}
  dest=${2:?$usage}
  shift 2
  patterns=("$@")
  for p in "${patterns[@]}"; do
    [ -n "$p" ] || { echo "$usage" >&2; exit 2; }
  done
  label=${patterns[*]}
else
  [ -z "$allow_empty" ] || { echo "$usage" >&2; exit 2; }
  [ $# = 3 ] || { echo "$usage" >&2; exit 2; }
  run=${1:?$usage}
  name=${2:?$usage}
  dest=${3:?$usage}
  label=$name
fi
repo=${GITHUB_REPOSITORY:?download-artifact.sh: GITHUB_REPOSITORY not set}
token=${GH_TOKEN:-${GITHUB_TOKEN:-}}
[ -n "$token" ] || { echo "download-artifact.sh: neither GH_TOKEN nor GITHUB_TOKEN set" >&2; exit 2; }
api=${GITHUB_API_URL:-https://api.github.com}
api=${api%/}
# (seconds between tries; the test's 0)
pause=${DOWNLOAD_ARTIFACT_PAUSE:-3}
tries=3

if command -v cygpath > /dev/null 2>&1; then
  dest=$(cygpath -u "$dest")
fi
rm -rf "$dest"
tmp_root=${RUNNER_TEMP:-${TMPDIR:-/tmp}}
if command -v cygpath > /dev/null 2>&1; then
  tmp_root=$(cygpath -u "$tmp_root")
fi
tmp=$(mktemp -d "$tmp_root/download-artifact.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

say_art() { echo "download-artifact.sh: $1 (run $run): $2" >&2; }
say() { say_art "$label" "$*"; }
give_up() {
  rm -rf "$dest"
  if [ -n "$optional" ]; then
    echo "::warning::download-artifact.sh: $label of run $run not downloaded whole ($*): left out" >&2
    exit 0
  fi
  say "$*"
  exit 1
}

# (GitHub's own requests carry the token; the blob's signed URL is asked with none: Azure refuses a request it does not
# know the Authorization of, 403)
gh_curl() {
  curl -sS --connect-timeout 15 --max-time 60 \
    -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" "$@"
}
size_of() { wc -c < "$1" | tr -d ' \r\n'; }
sha256_of() {
  if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print tolower($1)}' | tr -d '\r'
}

zip=$tmp/archive.zip
fetch() { curl -fsS --connect-timeout 15 --speed-limit 1024 --speed-time 20 "$@" -o "$zip" "$blob"; }

download_one() {
  local art_name=$1 url=$2 size=$3 digest=$4 out_dir=$5
  local want= whole= i blob rc got
  case $digest in sha256:*) want=$(printf '%s' "${digest#sha256:}" | tr '[:upper:]' '[:lower:]') ;; esac
  rm -f "$zip"
  for i in $(seq 1 "$tries"); do
    [ "$i" = 1 ] || sleep $((pause * (i - 1)))
    # (the blob's URL is signed for a minute or so: asked again each try, its redirect not followed with the token)
    blob=$(gh_curl -o /dev/null -w '%{http_code} %{redirect_url}' "$url" | tr -d '\r') || blob=
    case $blob in
      30[1237]\ ?*) blob=${blob#* } ;;
      *) say_art "$art_name" "no redirect to the blob, try $i of $tries (${blob:-no answer})"; continue ;;
    esac
    # (a cut download is taken on from where it was cut, but on the last try it is downloaded whole again; a file as long
    # as the artifact or longer is no cut one)
    if [ -s "$zip" ] && { [ "$i" = "$tries" ] || [ "$(size_of "$zip")" -ge "$size" ]; }; then rm -f "$zip"; fi
    if [ -s "$zip" ]; then
      fetch -C -
      rc=$?
      # (33: the server took no Range)
      if [ "$rc" = 33 ]; then rm -f "$zip"; fetch; rc=$?; fi
    else
      fetch
      rc=$?
    fi
    if [ "$rc" != 0 ]; then
      say_art "$art_name" "download, try $i of $tries, failed (curl $rc, $( [ -e "$zip" ] && size_of "$zip" || echo 0) of $size bytes)"
      continue
    fi
    got=$(size_of "$zip")
    if [ "$got" != "$size" ]; then
      say_art "$art_name" "download, try $i of $tries: $got bytes, not $size"
      rm -f "$zip"
      continue
    fi
    if [ -n "$want" ] && [ "$(sha256_of "$zip")" != "$want" ]; then
      say_art "$art_name" "download, try $i of $tries: its sha256 is not the artifact's digest"
      rm -f "$zip"
      continue
    fi
    whole=1
    break
  done
  [ -n "$whole" ] || return 1

  mkdir -p "$out_dir"
  if command -v unzip > /dev/null 2>&1; then
    unzip -qo "$zip" -d "$out_dir" < /dev/null
  elif command -v python3 > /dev/null 2>&1; then
    python3 -m zipfile -e "$zip" "$out_dir" < /dev/null
  elif command -v python > /dev/null 2>&1; then
    python -m zipfile -e "$zip" "$out_dir" < /dev/null
  else
    return 2
  fi || return 2
  rm -f "$zip"
  say_art "$art_name" "$size bytes${want:+, sha256 as its digest}"
}

if [ -z "$merge" ]; then
  # The artifact: the first of its name not expired
  found=
  for i in $(seq 1 "$tries"); do
    [ "$i" = 1 ] || sleep $((pause * (i - 1)))
    if body=$(gh_curl -f "$api/repos/$repo/actions/runs/$run/artifacts?name=$name&per_page=100") &&
      found=$(printf '%s' "$body" | jq -er --arg n "$name" \
        'first(.artifacts[] | select(.name == $n and (.expired | not))) | "\(.archive_download_url)\t\(.size_in_bytes)\t\(.digest // "")"' | tr -d '\r'); then
      break
    fi
    found=
    say "listing the run's artifacts, try $i of $tries, failed"
  done
  [ -n "$found" ] || give_up "no such artifact, or its run's artifacts not listed"
  IFS=$'\t' read -r url size digest <<EOF
$found
EOF
  download_one "$name" "$url" "$size" "$digest" "$tmp/out"
  rc=$?
  if [ "$rc" = 2 ]; then give_up "its zip not unzipped"; fi
  if [ "$rc" != 0 ]; then give_up "$tries tries"; fi
  { mkdir -p "$(dirname "$dest")" && mv "$tmp/out" "$dest"; } || give_up "not moved to $dest"
  exit 0
fi

# Merge mode: list all pages of the run's artifacts, deduplicate non-expired entries by name (newest id first),
# match against PATTERN..., download and unzip each into a staging dir, and move DEST into place atomically.
pages_file=$tmp/pages.ndjson
: > "$pages_file"
page=1
while [ "$page" -le 50 ]; do
  body=
  meta=
  for i in $(seq 1 "$tries"); do
    [ "$i" = 1 ] || sleep $((pause * (i - 1)))
    if body=$(gh_curl -f "$api/repos/$repo/actions/runs/$run/artifacts?per_page=100&page=$page") &&
      meta=$(printf '%s' "$body" | jq -er 'select(.artifacts | type == "array") | "\(.artifacts | length) \(.total_count // 0)"' | tr -d '\r'); then
      break
    fi
    body=
    meta=
    say "listing the run's artifacts (page $page), try $i of $tries, failed"
  done
  [ -n "$meta" ] || give_up "its run's artifacts not listed (page $page)"
  printf '%s\n' "$body" >> "$pages_file"
  read -r count total <<EOF
$meta
EOF
  if [ "$count" -lt 100 ] || { [ "$total" -gt 0 ] && [ $((page * 100)) -ge "$total" ]; }; then
    break
  fi
  page=$((page + 1))
done

all_file=$tmp/all.tsv
jq -rs '
  [.[].artifacts[] | select(.expired | not)]
  | group_by(.name)
  | map(sort_by(-(.id // 0)) | .[0])
  | .[]
  | "\(.name)\t\(.archive_download_url)\t\(.size_in_bytes)\t\(.digest // "")"
' "$pages_file" | tr -d '\r' > "$all_file" || give_up "could not parse run's artifacts"

matched_file=$tmp/matched.tsv
: > "$matched_file"
matched=0
while IFS=$'\t' read -r art_name url size digest <&3; do
  [ -n "$art_name" ] || continue
  hit=
  for pat in "${patterns[@]}"; do
    # shellcheck disable=SC2053
    if [[ "$art_name" == $pat ]]; then
      hit=1
      break
    fi
  done
  if [ -n "$hit" ]; then
    printf '%s\t%s\t%s\t%s\n' "$art_name" "$url" "$size" "$digest" >> "$matched_file"
    matched=$((matched + 1))
  fi
done 3< "$all_file"

if [ "$matched" = 0 ]; then
  if [ -n "$allow_empty" ]; then
    mkdir -p "$dest" || give_up "not made $dest"
    say "0 matching artifacts"
    exit 0
  fi
  give_up "no matching artifact"
fi

mkdir -p "$tmp/out"
while IFS=$'\t' read -r art_name url size digest <&3; do
  download_one "$art_name" "$url" "$size" "$digest" "$tmp/out"
  rc=$?
  if [ "$rc" = 2 ]; then give_up "$art_name: its zip not unzipped"; fi
  if [ "$rc" != 0 ]; then give_up "$art_name: $tries tries"; fi
done 3< "$matched_file"

{ mkdir -p "$(dirname "$dest")" && mv "$tmp/out" "$dest"; } || give_up "not moved to $dest"
