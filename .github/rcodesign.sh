#!/bin/sh
# Prints the path of rcodesign (indygreg/apple-platform-rs' apple-codesign, the release pinned below), fetched afresh
# into a directory of its own under $RUNNER_TEMP (or /tmp) and taken out of its archive only once the archive's sha256
# is the pinned one: .github/sign_rcodesign.py signs the station's darwin parts with it off a Mac.
#   rcodesign.sh
set -eu
version=0.29.0
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-musl sha=dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002 ;;
  Linux-aarch64) target=aarch64-unknown-linux-musl sha=4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f ;;
  Darwin-*) target=macos-universal sha=d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d ;;
  *) echo "rcodesign.sh: no rcodesign release for $(uname -sm)" >&2; exit 1 ;;
esac
name=apple-codesign-$version-$target
dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/rcodesign.XXXXXX")
curl -fsSL --retry 3 -o "$dir/$name.tar.gz" "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/$version/$name.tar.gz"
got=$( (sha256sum "$dir/$name.tar.gz" 2>/dev/null || shasum -a 256 "$dir/$name.tar.gz") | cut -d' ' -f1)
[ "$got" = "$sha" ] || { rm -rf "$dir"; echo "rcodesign.sh: $name.tar.gz is not the pinned one (sha256 $got)" >&2; exit 1; }
tar -xzf "$dir/$name.tar.gz" -C "$dir"
"$dir/$name/rcodesign" --version >&2
echo "$dir/$name/rcodesign"
