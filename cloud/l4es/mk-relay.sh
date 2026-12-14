#!/usr/bin/env bash
# Builds still.fail's regional iroh relay as an L4ES system image (README.md): Debian 13 with certbot (public-IP
# certificates by ACME HTTP-01), the pinned iroh-relay that .github/workflows/relay.yml publishes, the load reporter
# cloud/relay-load.sh, and this directory's stillfail-relay units, packed for L4ES's custom images
# (scripts/l4es-image.sh).
#
#   cloud/l4es/mk-relay.sh <out dir> [earlier.erofs]
#
# Writes <out dir>/monoid-relay-<sha256>.erofs.zst and <out dir>/monoid-relay.json. Given an earlier relay image's
# EROFS (decompressed, its verity tree cut off), its packages are kept and only what is below is installed again.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/../../scripts/l4es-image.sh"
out=$(realpath -m "${1:?usage: mk-relay.sh <out dir> [earlier.erofs]}")
earlier=${2:-}
# station/native/mesh/Cargo.toml's iroh; relay.yml publishes this binary.
relay_rev=101e686973793e9387c75ee31d03a6a8614b15e5
relay_sha=607ad95978704d133e6b2d67e4c8157879ab7aae580181cd3f41698cb81c45f3
certbot_version=5.9.0
l4es_work
root=$L4ES_WORK/root
if [ -n "$earlier" ]; then
  l4es_extract "$(realpath "$earlier")" "$root"
else
  l4es_debian "$root" curl,python3-venv
  $sudo chroot "$root" python3 -m venv /opt/certbot
  $sudo chroot "$root" /opt/certbot/bin/pip install --no-cache-dir "certbot==$certbot_version"
  $sudo chroot "$root" /opt/certbot/bin/certbot --version
  $sudo sh -c 'chroot "$1" /opt/certbot/bin/pip freeze > "$1/usr/share/stillfail-relay-python.txt"' sh "$root"
  l4es_debian_done "$root"
fi
for unit in stillfail-relay.service stillfail-relay-renew.service stillfail-relay-renew.timer \
  stillfail-relay-load.service stillfail-relay-load.timer; do
  $sudo install -m 644 "$here/$unit" "$root/etc/systemd/system/$unit"
done
$sudo chroot "$root" systemctl enable stillfail-relay.service stillfail-relay-renew.timer stillfail-relay-load.timer
$sudo install -D -m 644 "$here/stillfail-relay-nofile.conf" "$root/etc/systemd/system/stillfail-relay.service.d/10-nofile.conf"
curl -fsSL --retry 3 "https://app.still.fail/releases/relay/iroh-relay-$relay_rev-linux-x64" -o "$L4ES_WORK/iroh-relay"
printf '%s  %s\n' "$relay_sha" "$L4ES_WORK/iroh-relay" | sha256sum -c
# (a retained guest can have a local relay binary at the old path)
$sudo rm -f "$root/usr/local/bin/iroh-relay"
$sudo install -D -m 755 "$L4ES_WORK/iroh-relay" "$root/usr/libexec/stillfail/iroh-relay"
$sudo install -D -m 755 "$here/../relay-load.sh" "$root/usr/libexec/stillfail/relay-load"
$sudo install -D -m 755 "$here/stillfail-relay-load-run" "$root/usr/libexec/stillfail/relay-load-run"
$sudo install -m 755 "$here/stillfail-relay-start" "$root/usr/local/bin/stillfail-relay-start"
$sudo chroot "$root" /usr/libexec/stillfail/iroh-relay --version
l4es_pack "$root" monoid-relay "$out"
