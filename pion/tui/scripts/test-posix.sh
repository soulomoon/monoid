#!/bin/sh
set -eu
native=$(cd "$(dirname "$0")/../packages/tty/native" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
cc -std=c11 -Wall -Wextra -Werror -fsyntax-only "$native/tty_posix.c"
set --
if [ "$(uname -s)" = Linux ]; then
  set -- -fno-pie -no-pie -lutil
fi
cc -std=c11 -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-sanitize-recover=all \
  -DTUI_TEST "$native/tty_posix.c" "$native/tty_posix_test.c" "$@" -o "$build/tty-test"
# Let SIGSEGV reach the terminal's handler. ASan and UBSan still instrument memory accesses.
ASAN_OPTIONS=handle_segv=0 "$build/tty-test"

app=$(cd "$native/../../monoid_app" && pwd)
cc -std=c11 -Wall -Wextra -Werror -g -fsanitize=address,undefined -fno-sanitize-recover=all \
  "$app/native/platform_posix.c" "$app/test/platform_posix_test.c" "$@" -o "$build/platform-test"
"$build/platform-test"
