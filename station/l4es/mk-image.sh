#!/usr/bin/env bash
# Builds the Monoid station's L4ES system image (README.md): L4ES's standard x86_64 image with this directory's overlay
# added, packed for L4ES's custom images (scripts/l4es-image.sh).
#
#   station/l4es/mk-image.sh <out dir>
#
# Writes <out dir>/monoid-station-<sha256>.erofs.zst and <out dir>/monoid-station.json, the manifest the cloud reads
# (cloud/src/l4es.ts). CI runs it in a Debian 13 container (.github/workflows/monoid-station-image.yml).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../../scripts/l4es-image.sh"
out=$(realpath -m "${1:?usage: mk-image.sh <out dir>}")
l4es_work
root=$L4ES_WORK/root
l4es_standard "$root"
for f in fusermount3 juicefs curl; do
  $sudo chroot "$root" sh -c "command -v $f" > /dev/null || { echo "mk-image.sh: the base image has no $f" >&2; exit 1; }
done
$sudo install -m 755 "$here/monoid-station-start" "$root/usr/local/bin/monoid-station-start"
$sudo install -m 644 "$here/monoid-station.service" "$root/etc/systemd/system/monoid-station.service"
$sudo install -d -m 755 "$root/var/lib/stillfail"
$sudo chroot "$root" systemctl enable monoid-station.service
l4es_pack "$root" monoid-station "$out"
