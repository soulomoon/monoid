#!/bin/sh
# Install the Station overlay into an L4ES image root before it is packed.
set -eu
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo "Usage: $0 <L4ES image root>" >&2
  exit 2
fi
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$1" && pwd)
if [ "$root" = / ]; then
  echo "Use an L4ES staging root." >&2
  exit 2
fi
install -D -m 0755 "$here/stillfail-station-start" "$root/usr/local/bin/stillfail-station-start"
install -D -m 0644 "$here/station.service" "$root/etc/systemd/system/station.service"
mkdir -p "$root/etc/systemd/system/multi-user.target.wants" "$root/var/lib/stillfail"
ln -sfn ../station.service "$root/etc/systemd/system/multi-user.target.wants/station.service"
