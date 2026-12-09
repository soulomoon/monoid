#!/usr/bin/env bash
# Prints the path of the pinned Binaryen `wasm-opt` (version_125, as `monoid.yml` pins it),
# fetching and checking it once into ~/.cache/pion-plugin-sdk. The example plugins' committed
# hashes are of modules this exact `wasm-opt` optimised: pionc takes whatever `wasm-opt` it finds
# otherwise, or none, and the bytes differ.
set -euo pipefail

version=version_125
sha=7c3bc16599c8274a04d34a504fe4be2047884f900e0e2da2f6fb9cd667183be4
dir="${XDG_CACHE_HOME:-$HOME/.cache}/pion-plugin-sdk"
bin="$dir/binaryen-$version/bin/wasm-opt"

if [ ! -x "$bin" ]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) ;;
    *)
      echo "wasm-opt.sh: only linux-x64 is pinned here; set PION_WASM_OPT to Binaryen $version's wasm-opt" >&2
      exit 1
      ;;
  esac
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/binaryen.XXXXXX")"
  curl -fsSL --retry 3 -o "$tmp" \
    "https://github.com/WebAssembly/binaryen/releases/download/$version/binaryen-$version-x86_64-linux.tar.gz"
  echo "$sha  $tmp" | sha256sum -c - > /dev/null
  tar -xzf "$tmp" -C "$dir" "binaryen-$version/bin/wasm-opt"
  rm -f "$tmp"
fi
echo "$bin"
