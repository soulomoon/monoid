#!/usr/bin/env bash
# Builds still.fail's fixed-backend TCP entry as an L4ES system image (README.md): Debian 13 with HAProxy passing TLS
# bytes through to app.still.fail:443 (the caller's TLS session kept end to end), packed for L4ES's custom images
# (scripts/l4es-image.sh).
#
#   cloud/l4es/mk-entry.sh <out dir>
#
# Writes <out dir>/monoid-entry-<sha256>.erofs.zst and <out dir>/monoid-entry.json.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../../scripts/l4es-image.sh"
out=$(realpath -m "${1:?usage: mk-entry.sh <out dir>}")
l4es_work
root=$L4ES_WORK/root
l4es_debian "$root" haproxy
$sudo install -m 644 "$here/stillfail-entry.cfg" "$root/etc/haproxy/haproxy.cfg"
$sudo install -D -m 644 "$here/stillfail-entry-restart.conf" "$root/etc/systemd/system/haproxy.service.d/restart.conf"
$sudo chroot "$root" haproxy -c -f /etc/haproxy/haproxy.cfg
$sudo chroot "$root" systemctl enable haproxy.service
l4es_debian_done "$root"
l4es_pack "$root" monoid-entry "$out"
