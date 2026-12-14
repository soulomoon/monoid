#!/bin/bash
# The Apple apps' native pieces around the Pion core (STILLFAIL_CORE=pion, no Hermes): the core's Rust shell
# (client/shell) as a static library for an Apple target, its link line, and the header checks the core's Apple host
# shares with the app (the system's collation, Electron's sealed files). What it builds goes to pion/app/out/core.
#   scripts/core.sh shell [TARGET] | shell-apple [TARGET] | shell-libs [TARGET] | collate | sealed | sizes | clean
# SF_SRC: the still.fail checkout (default: this one, scripts/env.sh).
# TARGET: a Rust target (default aarch64-apple-darwin; aarch64-apple-ios, aarch64-apple-ios-sim for iOS).
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
cd "$SF_SRC"
OUT=${MBUI_CORE_OUT:-$A/out/core}
# The shell's intermediate build lives outside the checkout (and outside this repo): only the .a is kept in out/core.
CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$A/out/core-target}
export CARGO_TARGET_DIR
# rustup's cargo (it has the iOS targets), before Homebrew's.
[ -x "$HOME/.cargo/bin/cargo" ] && export PATH=$HOME/.cargo/bin:$PATH
mkdir -p "$OUT"

now() { python3 -c 'import time;print(time.time())'; }
since() { python3 -c "print(round($(now)-$1,2))"; }

# libstillfail_shell.a for TARGET: the crate is a cdylib + lib; `cargo rustc --crate-type staticlib` makes the
# archive without touching still.fail's Cargo.toml. What it needs from the system goes to out/core/shell-<target>.libs.
shell() {
  local target=${1:-aarch64-apple-darwin}
  local t0=$(now)
  (cd "$SF_SRC/client/shell" && cargo rustc --release --lib --crate-type staticlib --target $target \
      -- --print native-static-libs 2> >(tee $OUT/shell-$target.log >&2))
  # (rustc prints it only when it builds: a fresh build keeps the last one)
  local libs=$(grep -o 'native-static-libs: .*' $OUT/shell-$target.log | tail -1 | sed 's/native-static-libs: //')
  [ -n "$libs" ] && echo "$libs" > $OUT/shell-$target.libs
  mkdir -p $OUT/$target
  cp $CARGO_TARGET_DIR/$target/release/libstillfail_shell.a $OUT/$target/
  echo "shell $target in $(since $t0) s: $(stat -f %z $OUT/$target/libstillfail_shell.a) bytes; links: $(libs $target)"
}

# The shell for TARGET as still.fail's natives have it for the shell's sources now (scripts/native.ts shell-apple, by
# its key: built once on a Mac by CI's natives job, for macOS 11.0 and iOS 17.0; else as said by native.ts: built
# there), copied only when it differs (an unchanged one keeps its mtime). Fails where native.ts cannot say (no node, a
# checkout that is not git's).
shell_prebuilt() {
  local t dir
  case $1 in
    aarch64-apple-darwin) t=darwin-arm64 ;;
    aarch64-apple-ios) t=ios-arm64 ;;
    aarch64-apple-ios-sim) t=ios-sim-arm64 ;;
    *) return 1 ;;
  esac
  dir=$(node "$SF_SRC/scripts/native.ts" path shell-apple $t) || return 1
  mkdir -p $OUT/$1
  cmp -s "$dir/libstillfail_shell.a" $OUT/$1/libstillfail_shell.a || cp "$dir/libstillfail_shell.a" $OUT/$1/ || return 1
  cmp -s "$dir/libstillfail_shell.libs" $OUT/shell-$1.libs || cp "$dir/libstillfail_shell.libs" $OUT/shell-$1.libs || return 1
  echo "shell $1: still.fail's natives, shell-apple $t ($dir)"
}

# The shell's link line for TARGET, each library once (-framework X, -lY; clang adds -lSystem and -lobjc itself).
libs() {
  python3 -c '
import sys
t = open(sys.argv[1]).read().split(); out = []; i = 0
while i < len(t):
    x = t[i:i + 2] if t[i] == "-framework" else t[i:i + 1]; i += len(x)
    if " ".join(x) not in out and x[0] not in ("-lSystem", "-lobjc"): out.append(" ".join(x))
print(" ".join(out))' $OUT/shell-$1.libs
}

# What still.fail's desktop app (Electron's safeStorage) sealed, opened as the app built in its place opens it
# (pion/app/native/electron_sealed.h): electron_sealed_test.m against files made as that app makes them. No core, no
# Keychain.
sealed_test() {
  clang -fobjc-arc -O2 -Wall -I"$NATIVE" "$NATIVE/electron_sealed_test.m" -framework Foundation -o $OUT/sealed_test || return 1
  $OUT/sealed_test
}

# The order people read names in (apple_collate.h, the core's text.collate): apple_collate_test.m. No core.
collate_test() {
  local n="$SF_SRC/pion/client-core/packages/core_runtime/native"
  clang -fobjc-arc -O2 -Wall -I"$n" "$n/apple_collate_test.m" -framework Foundation -o $OUT/collate_test || return 1
  $OUT/collate_test
}

# (the shell's .a stripped only here, for its size: the apps link the unstripped one)
sizes() {
  for a in $OUT/*/libstillfail_shell.a; do
    [ -f "$a" ] && strip -S -x -o "${a%.a}.stripped.a" "$a" 2>/dev/null
  done
  ls -la $OUT/*/libstillfail_shell*.a 2>/dev/null
}

case "${1:-}" in
  shell) shell "${2:-}" ;;
  shell-apple) t=${2:-aarch64-apple-darwin}; shell_prebuilt $t || [ -f $OUT/$t/libstillfail_shell.a ] || shell $t ;;
  shell-libs) libs "${2:-aarch64-apple-darwin}" ;;
  collate) collate_test ;;
  sealed) sealed_test ;;
  sizes) sizes ;;
  clean) rm -rf "$CARGO_TARGET_DIR"; echo "removed $CARGO_TARGET_DIR (out/core kept)" ;;
  *) echo "usage: scripts/core.sh shell [TARGET] | shell-apple [TARGET] | shell-libs [TARGET] | collate | sealed | sizes | clean"; exit 2 ;;
esac
