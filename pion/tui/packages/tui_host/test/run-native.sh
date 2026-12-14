#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../../../../.." && pwd)
package="$root/pion/tui/packages/tui_host"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT HUP INT TERM

for core in pion ts; do
    set --
    if [ "$core" = ts ]; then set -- -DSTILLFAIL_CORE_TS; fi
    "${CC:-cc}" -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined \
        -fno-sanitize-recover=all "$@" -I"$root/pion/client-core/packages/core_abi/native" \
        "$package/test/native_test.c" "$package/native/tui_core_host.c" \
        "$package/native/tui_oauth.c" "$root/pion/app/packages/core/native/pion_core_bridge.c" \
        -pthread -o "$out/tui-host-$core"
    "$out/tui-host-$core"
done
