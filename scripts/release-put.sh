#!/bin/sh
# Puts releases made into a directory (scripts/release.sh or .github/release-desktop.sh with RELEASE_DIR) in the
# cloud's releases bucket, under the same names: the files first, side by side, then the feeds that say they are out
# (station*.json, …/latest.json, desktop/*.yml, modules/<id>/*.json), so nothing points at a
# file not there yet.
# CI builds the releases beside the check: an app's files, named by their version, are put by its own job at once
# (nothing points at them yet: --files); the station's, named the same each time, and every feed, once the check
# passed (.github/workflows/pipeline.yml, each part's put-*). --files takes each file it put out of the directory, leaving the feeds
# for the put after.
# --stage (the station's job, on the CI Mac): its files put in the bucket at once all the same, under staged/<when>-<commit>/,
# not carried to the put in a run artifact (that went up through the proxy the CI Mac's DNS sends GitHub to, 40 MB a release,
# 2026-10-23): each left in the directory as <name>.staged, saying where it is. A put finding one takes the file back
# from there first, and deletes it there once all is put (scripts/release-prune.ts deletes what stays after two days).
# --unstage <dir>: what was staged taken back into <dir> beside its marker (the job making the release's deltas needs the
# station's archives: scripts/release-deltas.ts); a put after takes the marker as taken, and deletes the staged copy.
# STILLFAIL_UNSTAGE_MATCH=<words>: only the files whose names have them (a deltas-station job's own platform's
# package, not the other three's, ~135 MB), the other markers left as they are.
# STILLFAIL_STAGED_LIST=<path>: append staged keys to <path> instead of deleting them inline, so a caller (CI put)
# drops them only after the whole job and its sibling release jobs succeed (leaving --failed reruns intact).
#   release-put.sh [--files | --feeds | --stage | --unstage] <dir>…
#   release-put.sh --hand <dir> | --unhand <dir> <name>… | --drop <name>…
#   release-put.sh --clean-uploaded <name> <local copy>
set -eu
root=${STILLFAIL_RELEASE_TOOLS_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}

# STILLFAIL_DIRECT_DNS (the CI Mac's CI jobs: .github/actions/setup-mac): Cloudflare's API reached directly, by the address
# that DNS server gives, not through the machine's own (the proxy on the home network, whose line went down for hours twice on
# 2026-10-21 and failed two releases' puts; directly the upload is ~4.5 MB/s against ~5.5). Unanswered: as before.
direct_ips=""
# (every curl to Cloudflare's API given up when its connection is not made or stalls under 1 KB/s for 20 s,
# the put tried again or wrangler's after: a TLS handshake to a blackholed direct IP waited 15 s on every upload and
# pushed monoid-hand past its 50 s cap in 47549217562/47547733189; fail over direct IPs in 6 s and prefer the last
# answering route in the parent shell while keeping all candidates as fallbacks)
direct_limits="--connect-timeout 6 --speed-limit 1024 --speed-time 20"
limits="--connect-timeout 15 --speed-limit 1024 --speed-time 20"
prefer_dns=""
if [ -n "${STILLFAIL_DIRECT_DNS:-}" ]; then
  # (two addresses, the second tried when the first's connection is not made: one alone timed out, main a1159d02f)
  direct_ips=$(dig +short +time=3 +tries=2 @"$STILLFAIL_DIRECT_DNS" api.cloudflare.com A 2>/dev/null | grep -E '^[0-9.]+$' | head -2 | tr '\n' ' ') || direct_ips=""
  if [ -n "$direct_ips" ]; then echo "Cloudflare's API directly, at ${direct_ips%% *}"
  else echo "Cloudflare's API: $STILLFAIL_DIRECT_DNS gave no address; through the machine's own DNS" >&2; fi
fi
cf_promote_direct() {
  other=""
  for cand in $direct_ips; do [ "$cand" = "$1" ] || other="$other $cand"; done
  direct_ips="$1$other"
}
# curl to Cloudflare's API: tries the preferred route first (direct IPs in order, or machine DNS if DNS last won),
# falling back to the remaining routes so neither direct IPs nor machine DNS are ever permanently dropped.
cf_curl() {
  if [ -n "$prefer_dns" ]; then
    # shellcheck disable=SC2086 # limits is words
    if curl $limits "$@"; then
      return 0
    fi
    for ip in $direct_ips; do
      # shellcheck disable=SC2086 # direct_limits is words
      if curl --resolve "api.cloudflare.com:443:$ip" $direct_limits "$@"; then
        prefer_dns=""
        cf_promote_direct "$ip"
        return 0
      fi
    done
    return 1
  fi
  for ip in $direct_ips; do
    # shellcheck disable=SC2086 # direct_limits is words
    if curl --resolve "api.cloudflare.com:443:$ip" $direct_limits "$@"; then
      cf_promote_direct "$ip"
      return 0
    fi
  done
  # shellcheck disable=SC2086 # limits is words
  if curl $limits "$@"; then
    prefer_dns=1
    return 0
  fi
  return 1
}
# The account the bucket is in, for Cloudflare's API: asked at the start, and again by each try while none was found
# (empty when the token cannot say): a start that could not reach the API left every try to wrangler, which a release
# job without cloud/node_modules cannot run (main a1159d02f's android). Run cf_curl in the parent shell (not $(...))
# so a working direct IP or DNS fallback discovered here stays promoted for every forked upload below.
account_id=${CLOUDFLARE_ACCOUNT_ID:-}
ensure_account_id() {
  [ -z "$account_id" ] || return 0
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || return 1
  acct_answer=$(mktemp)
  if cf_curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts" > "$acct_answer" 2>/dev/null; then
    account_id=$(grep -o '"id":"[0-9a-f]\{32\}"' "$acct_answer" | head -1 | cut -d'"' -f4) || account_id=""
  else
    account_id=""
  fi
  rm -f "$acct_answer"
  [ -n "$account_id" ]
}
ensure_account_id || true
# The object put straight through Cloudflare's API, as wrangler does it, without its start-up and at the speed the line
# has (a 148 MB zip took wrangler ~45 s from the CI Mac, whose upload is ~5.5 MB/s): wrangler when that cannot be done.
# R2's answer names the object's MD5 as it was written (its etag, one request's upload): the same as the file's, it is
# in the bucket as made, said where STILLFAIL_PUT_RECEIPTS names a directory (pion/app/scripts/beta.sh: then not
# fetched back whole to be compared, 20-105 s of GitHub's runners now and then, main ae77ba19, 2a233edf, 2026-11-02).
api_put() {
  ensure_account_id || return 1
  answer=$(mktemp)
  cf_curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: $3" -T "$2" \
    "https://api.cloudflare.com/client/v4/accounts/$account_id/r2/buckets/stillfail-releases/objects/$1" > "$answer" || { rm -f "$answer"; return 1; }
  etag=$(grep -o '"etag":"[0-9a-f]\{32\}"' "$answer" | head -1 | cut -d'"' -f4) || etag=""
  rm -f "$answer"
  if [ -n "${STILLFAIL_PUT_RECEIPTS:-}" ] && [ -n "$etag" ] && [ "$etag" = "$(md5_of "$2")" ]; then
    mkdir -p "$STILLFAIL_PUT_RECEIPTS" && printf '%s\n' "$etag" > "$STILLFAIL_PUT_RECEIPTS/$(printf %s "$1" | tr / _)"
  fi
  return 0
}
md5_of() { if command -v md5sum > /dev/null; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi; }
sha256_of() { if command -v sha256sum > /dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# A name the cloud serves as never changing (cloud/src/release-names.ts isImmutableRelease: named by its version or its
# content, `public, max-age=31536000, immutable`, kept at Cloudflare's edge), held equal to it by
# test/release-write-once.test.ts. Such a name is written once: what the cloud's data centers, and any cache between a
# client and them, kept of it is never asked again, so other bytes put over it are answered with the first for a year
# against a feed naming the second's (FB-138: a stable run made twice of one version, 2026-12-09).
immutable_re='^(fonts|natives)/|-[0-9.]+-(arm64-mac\.zip|(x64|arm64)-win\.exe)(\.blockmap|\.raw\.zst|\.from-[0-9]+\.delta)?$|^desktop/web/stillfail-beta-web-[0-9.]+\.tar\.gz$|-[0-9]+\.apk(\.from-[0-9]+\.delta)?$|^linux/stillfail-mbui-[0-9]+-(x64|arm64)-linux\.tar\.gz\.from-[0-9]+\.delta$|^station/archive/(stable|beta)/[0-9]+-[0-9a-f]{64}-|^node/node-v[0-9.]+-[a-z0-9-]+\.(tar\.gz|zip)(\.sha256)?$|^modules/[a-z][a-z0-9]*/[a-z][a-z0-9]*-0\.1\.[0-9]+(-[a-z0-9-]+)?\.tar\.gz$|^site/film-[a-z]+-[0-9]+\.mp4$|^tui/monoid-tui-[0-9.]+-[0-9a-f]{16}-(darwin-arm64|linux-x64|linux-arm64)\.tar\.gz$'
immutable() { printf '%s\n' "$1" | grep -Eq "$immutable_re"; }
# published <name in the bucket> <file>: what the bucket holds under the name, by its bytes (never by its size or ETag,
# which a multipart upload makes no MD5): 0 these very bytes, 1 nothing, 2 other bytes, 3 not known (to try again).
published() {
  there_=$(mktemp)
  code=""
  if ensure_account_id; then
    # (the answer's status alone on stdout: each route cf_curl tried before says 000, the last answering one its own)
    code=$(cf_curl -sS -o "$there_" -w '%{http_code}' -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$account_id/r2/buckets/stillfail-releases/objects/$1" 2>/dev/null) || code=""
    code=${code#"${code%???}"}
  fi
  case $code in
    200) ;;
    404) rm -f "$there_"; return 1 ;;
    *)
      # (wrangler's, as put falls back to it: its refusal of a key it has not told apart from its failure but by its words)
      if ! said=$( (cd "$root/cloud" && pnpm exec wrangler r2 object get "stillfail-releases/$1" --file "$there_" --remote) 2>&1); then
        rm -f "$there_"
        case $said in *"does not exist"* | *NoSuchKey* | *"not found"* | *"Not Found"*) return 1 ;; esac
        return 3
      fi ;;
  esac
  if cmp -s "$there_" "$2"; then rm -f "$there_"; return 0; fi
  rm -f "$there_"
  return 2
}
# put <name in the bucket> <file> <content type>, tried again twice when Cloudflare's API fails on the way. A name
# written once (immutable) is looked at first: the same bytes there are not put again, other bytes there are never put
# over (the put refused, the run failing), but natives/ (any build of a part's source key is one, and nothing names
# its bytes: the one there kept, as native.ts's own re-check before it publishes keeps it).
put() {
  for try in 1 2 3; do
    if immutable "$1"; then
      seen=0
      # (what the look before the put saw: these bytes or nothing there, not asked again)
      looked_="${looked:-}/$(printf %s "$1" | tr / _)"
      if [ $try = 1 ] && [ -n "${looked:-}" ] && [ -f "$looked_" ]; then read -r seen _ < "$looked_"; else published "$1" "$2" || seen=$?; fi
      case $seen in
        0) echo "$1 there already, these very bytes: not put again"; return 0 ;;
        2)
          case $1 in natives/*) echo "$1 there already from another build of its source: that one kept"; return 0 ;; esac
          echo "release-put.sh: $1 is in the bucket already with other bytes, and a name written once is never put over" \
            "(cloud/src/release-names.ts isImmutableRelease: served as never changing, kept at the edge and by caches between)." \
            "To finish a release that failed, re-run only its failed jobs in the run that published it; else release another commit." >&2
          return 2 ;;
        3) echo "could not tell what the bucket holds as $1 (try $try)" >&2
          [ $try = 3 ] || sleep 15
          continue ;;
      esac
    fi
    how=api
    { api_put "$@" || { how=wrangler; (cd "$root/cloud" && pnpm exec wrangler r2 object put "stillfail-releases/$1" --file "$2" --content-type "$3" --remote >/dev/null); }; } && {
      echo "uploaded $1 ($(du -h "$2" | cut -f1), $how)"; return 0; }
    [ $try = 3 ] || { echo "putting $1 failed (try $try), trying again" >&2; sleep 15; }
  done
  return 1
}
# get <name in the bucket> <file>, and drop <name in the bucket>: as put, through Cloudflare's API or wrangler.
api_get() {
  ensure_account_id || return 1
  cf_curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -o "$2" \
    "https://api.cloudflare.com/client/v4/accounts/$account_id/r2/buckets/stillfail-releases/objects/$1"
}
get() {
  for try in 1 2 3; do
    { api_get "$@" || (cd "$root/cloud" && pnpm exec wrangler r2 object get "stillfail-releases/$1" --file "$2" --remote >/dev/null); } && return 0
    [ $try = 3 ] || { echo "getting $1 failed (try $try), trying again" >&2; sleep 15; }
  done
  return 1
}
# A build's warm directory holds a second copy of the signed Mac archive. Remove it only after reading the object back
# from R2 and comparing every byte. If the read or comparison fails, keep the local copy for a retry.
clean_uploaded() {
  [ -f "$2" ] || return 0
  back=$(mktemp)
  if get "$1" "$back" && cmp -s "$back" "$2"; then
    rm -f "$back"
    rm -f "$2" || { echo "could not remove $2" >&2; return 1; }
    echo "removed uploaded local copy of $1"
  else
    rm -f "$back"
    echo "could not verify $1 in R2; kept $2" >&2
    return 1
  fi
}
# --files receives a staging copy. The optional source identifies the warm build copy of this one object; compare
# them before cleaning it, so a later build with a different file at that path cannot be removed accidentally.
clean_cache_copy() {
  [ "$1" = "${STILLFAIL_RELEASE_CACHE_KEY:-}" ] || return 0
  source=${STILLFAIL_RELEASE_CACHE_SOURCE:-}
  [ -n "$source" ] && [ -f "$source" ] || return 0
  if ! cmp -s "$2" "$source"; then
    echo "local copy of $1 differs from the upload; kept $source" >&2
    return 0
  fi
  clean_uploaded "$1" "$source"
}
drop() {
  if ensure_account_id; then
    cf_curl -fsS -X DELETE -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      "https://api.cloudflare.com/client/v4/accounts/$account_id/r2/buckets/stillfail-releases/objects/$1" > /dev/null && return 0
  fi
  (cd "$root/cloud" && pnpm exec wrangler r2 object delete "stillfail-releases/$1" --remote >/dev/null)
}
type_of() {
  case $1 in
    *.json) echo application/json ;;
    *.yml) echo "text/yaml; charset=utf-8" ;;
    *.tar.gz) echo application/gzip ;;
    *.sha256) echo "text/plain; charset=utf-8" ;;
    *.zip) echo application/zip ;;
    *.dmg) echo application/x-apple-diskimage ;;
    *.apk) echo application/vnd.android.package-archive ;;
    *.zst) echo application/zstd ;;
    *.xz) echo application/x-xz ;;
    *) echo application/octet-stream ;;
  esac
}
feed() { case $1 in station*.json | */latest.json | desktop/*.yml | modules/*.json) return 0 ;; *) return 1 ;; esac; }
# What a pass puts: a Node first (a station's release that names it is fetched by its fixed name, not through a feed),
# then the other files, then the feeds.
pass_of() { case $1 in node/*) echo node ;; *) if feed "$1"; then echo feeds; else echo files; fi ;; esac; }

passes="node files feeds"
taken=""
case "${1:-}" in
  --files) passes="node files"; taken=yes; shift ;;
  --feeds) passes=feeds; shift ;;
  --unstage)
    shift
    for dir in "$@"; do
      for marker in $(cd "$dir" && find . -type f -name '*.staged' | sed 's|^\./||' | sort); do
        file="$dir/${marker%.staged}"
        [ -f "$file" ] && continue
        case ${STILLFAIL_UNSTAGE_MATCH:-} in "") ;; *) case $marker in *"$STILLFAIL_UNSTAGE_MATCH"*) ;; *) continue ;; esac ;; esac
        get "$(cat "$dir/$marker")" "$file.part" || { rm -f "$file.part"; echo "could not get ${marker%.staged} back" >&2; exit 1; }
        mv "$file.part" "$file"; echo "got ${marker%.staged} back"
      done
    done
    exit 0 ;;
  --clean-uploaded)
    [ "$#" -eq 3 ] || { echo "usage: release-put.sh --clean-uploaded <name> <local copy>" >&2; exit 1; }
    clean_uploaded "$2" "$3"
    exit 0 ;;
  --stage)
    shift
    stage="staged/$(date -u +%s)-${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}"
    for dir in "$@"; do
      [ -d "$dir" ] || { echo "no releases in $dir" >&2; exit 1; }
      pids=""
      for name in $(cd "$dir" && find . -type f ! -name '*.staged' | sed 's|^\./||' | sort); do
        if feed "$name"; then continue; fi
        { put "$stage/$name" "$dir/$name" "$(type_of "$name")" && printf '%s\n' "$stage/$name" > "$dir/$name.staged" && rm "$dir/$name"; } &
        pids="$pids $!"
      done
      for pid in $pids; do wait "$pid" || { echo "not all of $dir was staged" >&2; exit 1; }; done
    done
    exit 0 ;;
  # --hand <dir>: what is left in a job's directory (its feeds, the .staged markers), as one tar, put under staged/
  # as --stage puts files, its name said on stdout: what a job on the CI Mac hands the put, not in a run artifact (whose
  # upload, through the proxy the CI Mac's DNS sends GitHub to, broke off: ECONNRESET, main's android 09a022da and 5c89fdd1,
  # 2026-10-29). --unhand <dir> <name>…: each taken back into <dir>, left there for a rerun of the put until --drop
  # <name>… deletes it once all is put (deleted as soon as it was taken back, a put cancelled on the way left its rerun
  # nothing to take back: 404, main 912c3551, 2026-11-03).
  --hand)
    dir=$2; [ -d "$dir" ] || { echo "no releases in $dir" >&2; exit 1; }
    key="staged/$(date -u +%s)-${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}/hand-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n').tar"
    # (COPYFILE_DISABLE: macOS's tar without its ._ files of each file's extended attributes)
    tar_=$(mktemp); (cd "$dir" && COPYFILE_DISABLE=1 tar -cf "$tar_" .)
    if [ -n "${STILLFAIL_HAND_SHA256_OUT:-}" ]; then
      sha256_of "$tar_" > "$STILLFAIL_HAND_SHA256_OUT"
    fi
    put "$key" "$tar_" application/x-tar >&2; rm -f "$tar_"
    echo "$key"; exit 0 ;;
  --unhand)
    dir=$2; shift 2; mkdir -p "$dir"
    if [ -n "${STILLFAIL_HAND_EXPECT_SHA256:-}" ]; then
      [ "$#" -eq 1 ] || { echo "STILLFAIL_HAND_EXPECT_SHA256 requires exactly one handoff key" >&2; exit 1; }
      case "$STILLFAIL_HAND_EXPECT_SHA256" in *[!0-9a-f]*|'') echo "invalid STILLFAIL_HAND_EXPECT_SHA256" >&2; exit 1 ;; esac
      [ "${#STILLFAIL_HAND_EXPECT_SHA256}" -eq 64 ] || { echo "invalid STILLFAIL_HAND_EXPECT_SHA256 length" >&2; exit 1; }
    fi
    for key in "$@"; do
      tar_=$(mktemp); get "$key" "$tar_" || { rm -f "$tar_"; echo "could not get $key back" >&2; exit 1; }
      if [ -n "${STILLFAIL_HAND_EXPECT_SHA256:-}" ]; then
        got_sha=$(sha256_of "$tar_")
        if [ "$got_sha" != "$STILLFAIL_HAND_EXPECT_SHA256" ]; then
          rm -f "$tar_"
          echo "handoff digest mismatch for $key: got $got_sha, expected $STILLFAIL_HAND_EXPECT_SHA256" >&2
          exit 1
        fi
      fi
      tar -xf "$tar_" -C "$dir"; rm -f "$tar_"; echo "got $key back"
    done
    exit 0 ;;
  --drop)
    shift
    for key in "$@"; do drop "$key" || echo "deleting $key failed: scripts/release-prune.ts deletes it in two days" >&2; done
    exit 0 ;;
esac
# The files staged before (--stage), taken back first (by a put of the files: --feeds leaves them).
staged=""
for dir in "$@"; do
  [ -d "$dir" ] || { echo "no releases in $dir" >&2; exit 1; }
  case $passes in *files*) ;; *) continue ;; esac
  for marker in $(cd "$dir" && find . -type f -name '*.staged' | sed 's|^\./||' | sort); do
    key=$(cat "$dir/$marker")
    # (taken back already by --unstage)
    [ -f "$dir/${marker%.staged}" ] || get "$key" "$dir/${marker%.staged}" || { echo "could not get $key back" >&2; exit 1; }
    rm "$dir/$marker"; staged="$staged $key"
    echo "got ${marker%.staged} back from $key"
  done
done
# Every name written once is looked at before anything is put: one there with other bytes refuses the whole put, so
# that no file beside it (a .sig, a feed) is put over for an installer refused (a stable rerun's Windows x64 put its new
# .sig over and was refused its .exe, 2026-12-11).
looked=""
case $passes in *files*)
  looked=$(mktemp -d)
  for dir in "$@"; do
    pids=""
    for name in $(cd "$dir" && find . -type f | sed 's|^\./||' | sort); do
      immutable "$name" || continue
      case $name in natives/*) continue ;; esac
      { seen=0; published "$name" "$dir/$name" || seen=$?; echo "$seen $name" > "$looked/$(printf %s "$name" | tr / _)"; } &
      pids="$pids $!"
    done
    for pid in $pids; do wait "$pid"; done
  done
  refused=""
  for f in "$looked"/*; do [ -f "$f" ] && read -r seen name < "$f" && [ "$seen" = 2 ] && refused="$refused $name"; done
  if [ -n "$refused" ]; then
    for name in $refused; do echo "release-put.sh: $name is in the bucket already with other bytes, and a name written once is never put over" \
      "(cloud/src/release-names.ts isImmutableRelease: served as never changing, kept at the edge and by caches between)." >&2; done
    echo "release-put.sh: nothing put. To finish a release that failed, re-run only its failed jobs in the run that published it;" \
      "if they built anew what it had put, delete the files no feed names (stable-release-drop.yml) first; else release another commit." >&2
    rm -rf "$looked"; exit 2
  fi ;;
esac
for dir in "$@"; do
  names=$(cd "$dir" && find . -type f | sed 's|^\./||' | sort)
  for pass in $passes; do
    pids=""
    for name in $names; do
      [ "$(pass_of "$name")" = "$pass" ] || continue
      # (an Android release's symbols, scripts/release.sh's: never a reason to fail or hold back the put, a warning;
      # taken out all the same, so no later put tries them again)
      case $name in symbols/*)
        { put "$name" "$dir/$name" "$(type_of "$name")" || echo "release-put.sh: warning: $name not put (the release goes on without it)" >&2
          if [ -n "$taken" ]; then rm -f "$dir/$name"; fi; } &
        pids="$pids $!"; continue ;;
      esac
      { put "$name" "$dir/$name" "$(type_of "$name")" && clean_cache_copy "$name" "$dir/$name" && if [ -n "$taken" ]; then rm "$dir/$name"; fi; } &
      pids="$pids $!"
    done
    for pid in $pids; do wait "$pid" || { echo "not all of $dir was put" >&2; exit 1; }; done
  done
done
[ -z "$looked" ] || rm -rf "$looked"
if [ -n "${STILLFAIL_STAGED_LIST:-}" ]; then
  for key in $staged; do
    printf '%s\n' "$key" >> "$STILLFAIL_STAGED_LIST" || echo "recording $key in $STILLFAIL_STAGED_LIST failed: scripts/release-prune.ts deletes it in two days" >&2
  done
else
  for key in $staged; do drop "$key" || echo "deleting $key failed: scripts/release-prune.ts deletes it in two days" >&2; done
fi
