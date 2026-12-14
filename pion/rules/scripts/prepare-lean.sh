#!/usr/bin/env bash
# Prepare only upstream libraries. The proof job gets a new project directory.
set -euo pipefail
proofs=$(cd "$(dirname "$0")/../proofs" && pwd)
cache=${RULES_LEAN_CACHE:-"$proofs/.deps"}
key=$(cd "$proofs" && sha256sum lean-toolchain lake-manifest.json ../scripts/prepare-lean.sh | sha256sum | cut -d' ' -f1)
if [[ ${1:-} == --key ]]; then echo "$key"; exit 0; fi
mkdir -p "$cache"
cd "$cache"
if [[ -d "$key" ]]; then
  "$key/bin/lean" --version
  exit 0
fi
work=$(mktemp -d .prepare.XXXXXX)
trap 'rm -rf "$work"' EXIT
# Absolute name for the trap when a download fails inside a subdirectory.
work="$PWD/$work"
cd "$work"
export CI=true LEAN_NUM_THREADS=${LEAN_NUM_THREADS:-4}
export MATHLIB_CACHE_DIR=$PWD/downloads
unset LEAN_PATH LEAN_SRC_PATH LEAN_SYSROOT LAKE_HOME
aeneas=1dc8ad31b1b062a77c50e29144a6c7bba955fa09
version=4.36.0-rc2
test "$(cat "$proofs/lean-toolchain")" = "leanprover/lean4:v$version"

unpack() {
  curl -fsSL "$1" -o "$3"
  echo "$2  $3" | sha256sum --check
  mkdir -p "$4"
  tar -xf "$3" -C "$4" --strip-components="$5"
  rm "$3"
}

unpack "https://github.com/leanprover/lean4/releases/download/v$version/lean-$version-linux.tar.zst" \
    0a0a3208617e9eab92f1041efa83ad94d405e69d172fb654a62dbfa9fbc5313b lean.tar.zst lean 1
export PATH="$PWD/lean/bin:$PATH"
lean --version
mkdir -p aeneas
curl -fsSL "https://codeload.github.com/AeneasVerif/aeneas/tar.gz/$aeneas" |
    tar -xz -C aeneas --strip-components=3 "aeneas-$aeneas/backends/lean"
unpack https://github.com/AeneasVerif/aeneas/releases/download/nightly-2026.11.18-1dc8ad3/lean-build-aeneas-x86_64-unknown-linux-gnu.tar.gz \
    51c0b64f30dcb96d6db4508142f6752006dac06b2ea03b75804a4377873ee11f aeneas.tar.gz aeneas/.lake/build 0
test -f aeneas/.lake/build/lib/lean/Aeneas.olean
cd aeneas
python3 - "$proofs/lake-manifest.json" <<'PY'
import json, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

def revisions(path):
    return {p["name"]: (p["url"], p["rev"]) for p in json.load(open(path))["packages"] if p["type"] == "git"}

deps = revisions("lake-manifest.json")
if deps != revisions(sys.argv[1]) or deps["mathlib"][1] != "9d581dfff2e41de989072ea63abf3daf69311520":
    sys.exit("Aeneas and the proof project need the same pinned dependencies")

def fetch(name):
    url, rev = deps[name]
    d = Path(".lake/packages") / name
    git = ["git", "-C", d]
    subprocess.run(["git", "init", "-q", d], check=True)
    subprocess.run(git + ["remote", "add", "origin", url], check=True)
    subprocess.run(git + ["fetch", "-q", "--depth=1", "origin", rev], check=True)
    subprocess.run(git + ["checkout", "-q", "--detach", rev], check=True)
    if subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip() != rev:
        sys.exit(f"Wrong revision for {name}")
    print(name, rev, flush=True)

with ThreadPoolExecutor(4) as pool:
    list(pool.map(fetch, deps))
PY
# Cache the imports of this revision, including meta imports and 'import all'.
mapfile -t imports < <(grep -rhE 'import (all )?(Mathlib|Batteries)\.' Aeneas AeneasMeta |
  sed -E 's/.*import (all )?([^ ]+).*/\2/' | sort -u)
test ${#imports[@]} -gt 0
lake exe cache get "${imports[@]}"
du -sh .lake/build .lake/packages ../lean
# Retain only the Lean runtime and compiled upstream imports. Nothing in
# this directory has seen a local proof, a generated module or a Pion file.
cd "$work"
mkdir -p runtime/bin runtime/lib/lean runtime/upstream
cp lean/bin/lean runtime/bin/
cp -al lean/lib/lean/. runtime/lib/lean/
for dir in aeneas/.lake/build/lib/lean aeneas/.lake/packages/*/.lake/build/lib/lean; do
  cp -al "$dir"/. runtime/upstream/
done
find runtime/lib/lean -type f ! -name '*.olean' ! -name '*.olean.private' ! -name '*.olean.server' \
  ! -name '*.ir*' ! -name '*.so' -delete
echo 'import Aeneas' > Sample.lean
LEAN_PATH="$PWD/runtime/upstream" runtime/bin/lean Sample.lean
du -sh runtime
mv -T runtime "../$key"
