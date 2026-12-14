#!/bin/sh
set -eu
app=$(cd "$(dirname "$0")/../packages/monoid_app" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
set --
if [ "$(uname -s)" = Linux ]; then
  set -- -fno-pie -no-pie -lutil
fi
cc -std=c11 -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-sanitize-recover=all \
  "$app/native/platform_posix.c" "$app/test/platform_posix_test.c" "$@" -o "$build/platform-test"
"$build/platform-test"
