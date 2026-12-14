#!/usr/bin/env bash
# The lockfiles' git checkouts of the repositories named, whole, as pionc makes them for a repository whose packages
# carry native code (`<git_root>/checkouts/<rev>`: the tree at the locked rev, no .git), each repository and rev in
# parallel, so they are there before pionc is: pion-ui.yml's Windows jobs make invar's while the toolchain builds and
# leave every other repository to `pionc fetch --locked` (pion-packages' revs it cuts to what their locked packages
# read, `sparse/<rev>`). Fails if any clone or checkout does.
#   pion_git_checkouts.sh --repo URL [--repo URL]... [--webview2 LOCK] GIT_ROOT MIRRORS LOCK...
# --webview2 LOCK: run fetch-webview2.sh of each of LOCK's checkouts that has one (invar's Windows host SDK), beside
# the checkouts rather than in series before the build.
set -euo pipefail

REPOS=""
WEBVIEW2_LOCK=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPOS="$REPOS $2"; shift 2 ;;
    --webview2) WEBVIEW2_LOCK="$2"; shift 2 ;;
    *) break ;;
  esac
done
if [ -z "$REPOS" ] || [ $# -lt 3 ]; then
  echo "usage: $0 --repo URL [--repo URL]... [--webview2 LOCK] GIT_ROOT MIRRORS LOCK..." >&2
  exit 64
fi
GIT_ROOT="$1"
MIRRORS="$2"
shift 2

revs_of() { # url lock... -> the url's locked revs
  u="$1"
  shift
  awk -v u="\"$u\"" '/^git = /{g=$3} /^rev = /{if (g == u) print $3}' "$@" | tr -d '"' | sort -u
}

mkdir -p "$GIT_ROOT/checkouts" "$MIRRORS"
pids=""
for url in $REPOS; do
  (
    set -euo pipefail
    revs="$(revs_of "$url" "$@")"
    if [ -z "$revs" ]; then
      echo "pion_git_checkouts: $url is locked at no rev" >&2
      exit 1
    fi
    mirror="$MIRRORS/$(basename "$url")"
    git clone -q --bare "$url" "$mirror"
    rpids=""
    for rev in $revs; do
      (
        set -euo pipefail
        tmp="$GIT_ROOT/checkouts/$rev.tmp"
        git clone -q --shared --no-checkout "$mirror" "$tmp"
        git -C "$tmp" -c advice.detachedHead=false checkout -q --detach "$rev"
        rm -rf "$tmp/.git"
        mv "$tmp" "$GIT_ROOT/checkouts/$rev"
      ) &
      rpids="$rpids $!"
    done
    for pid in $rpids; do wait "$pid"; done
    if [ -n "$WEBVIEW2_LOCK" ]; then
      for rev in $(revs_of "$url" "$WEBVIEW2_LOCK"); do
        f="$GIT_ROOT/checkouts/$rev/packages/host/tools/fetch-webview2.sh"
        if [ -f "$f" ]; then sh "$f"; fi
      done
    fi
  ) &
  pids="$pids $!"
done
rc=0
for pid in $pids; do wait "$pid" || rc=1; done
exit "$rc"
