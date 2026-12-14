# Shared steps of Monoid's L4ES system images (sourced, not run): the station's (station/l4es/mk-image.sh) and the
# relay's and TCP entry's (cloud/l4es/mk-relay.sh, mk-entry.sh). Each image is a root tree, made from L4ES's pinned
# standard image or from Debian by mmdebstrap, then packed one way for L4ES's custom images (DESIGN §27): lz4hc EROFS
# of 4 KiB blocks followed by a SHA-256 dm-verity tree without a superblock (§7.3: hash and data blocks of 4096
# bytes, the tree from `data_blocks`, the salt the raw image's sha256), compressed by zstd with its content size.
#
# Needs Linux (root, or sudo), curl, zstd, erofs-utils 1.8 or later (fsck.erofs with --xattrs: Debian 13's, not Ubuntu
# 24.04's 1.7), cryptsetup's veritysetup, and mmdebstrap for the images made from Debian.

# L4ES's standard x86_64 image l4es-debian-aaa7192-r7 (AFK-surf/l4h-sandbox publish-image.yml): the sha256 of the
# published file, and the data blocks before its verity tree. It carries systemd, OpenSSH, sudo, curl, fuse3 and the
# pinned juicefs that persistent volumes need (§27.3, §35).
L4ES_BASE_SHA256=5fd3e38decf22e237c9f3f0545da74b4f3c3829b04e7a996d1fc9926a4d51154
L4ES_BASE_DATA_BLOCKS=289038

sudo=sudo
[ "$(id -u)" -ne 0 ] || sudo=
# (Debian keeps veritysetup and mmdebstrap's helpers in /usr/sbin, off a user's PATH)
PATH=$PATH:/usr/sbin:/sbin

# l4es_work: a work directory of its own, removed as the script ends (its trees are root's).
l4es_work() {
  L4ES_WORK=$(mktemp -d)
  trap '$sudo rm -rf "$L4ES_WORK"' EXIT
}

# l4es_extract <erofs> <root>: an EROFS image's tree, ownership, modes and xattrs kept.
l4es_extract() {
  $sudo fsck.erofs --extract="$2" --preserve --xattrs "$1"
}

# l4es_standard <root>: L4ES's standard image, checked by its sha256, as a tree.
l4es_standard() {
  curl -fsSL --retry 3 "https://images.l4es.dev/$L4ES_BASE_SHA256" -o "$L4ES_WORK/base"
  echo "$L4ES_BASE_SHA256  $L4ES_WORK/base" | sha256sum -c --quiet -
  if [ "$(head -c4 "$L4ES_WORK/base" | od -An -tx1 | tr -d ' \n')" = "28b52ffd" ]; then
    zstd -dq --rm "$L4ES_WORK/base" -o "$L4ES_WORK/base.img"
  else
    mv "$L4ES_WORK/base" "$L4ES_WORK/base.img"
  fi
  # (the EROFS alone: the verity tree after its data blocks is the base's own)
  truncate -s $((L4ES_BASE_DATA_BLOCKS * 4096)) "$L4ES_WORK/base.img"
  l4es_extract "$L4ES_WORK/base.img" "$1"
  rm -f "$L4ES_WORK/base.img"
}

# l4es_debian <root> <packages,…>: a minimal Debian 13 for a sandbox (systemd, sshd for L4ES's platform layer), with
# nothing of its own that L4ES's initramfs and platform layer do (network, getty, timers on a disposable disk), its
# root locked and its package list kept in /usr/share/l4es-image-packages.txt for later rebuilds. `l4es_debian_done`
# after anything else is installed.
l4es_debian() {
  $sudo mmdebstrap --architectures=amd64 --variant=minbase \
    --include="systemd-sysv,udev,dbus,openssh-server,sudo,iproute2,ca-certificates,procps,e2fsprogs,dmsetup,$2" \
    --customize-hook='rm -f "$1"/etc/ssh/ssh_host_*' \
    trixie "$1" http://deb.debian.org/debian
  $sudo chroot "$1" systemctl mask serial-getty@hvc0.service getty@tty1.service \
    systemd-networkd.service systemd-networkd-wait-online.service systemd-timesyncd.service \
    apt-daily.timer apt-daily-upgrade.timer e2scrub_all.timer fstrim.timer
  $sudo chroot "$1" passwd -l root > /dev/null
  $sudo truncate -s 0 "$1/etc/fstab"
  $sudo rm -f "$1/etc/resolv.conf"
}

# l4es_debian_done <root>: apt's caches gone, the package list kept, systemd's update marks set.
l4es_debian_done() {
  $sudo rm -rf "$1/var/lib/apt/lists" "$1/var/cache/apt/archives"
  $sudo sh -c 'chroot "$1" dpkg-query -W > "$1/usr/share/l4es-image-packages.txt"' sh "$1"
  $sudo chroot "$1" /usr/lib/systemd/systemd-update-done
}

# l4es_pack <root> <name> <out dir>: the tree packed for L4ES as <out dir>/<name>-<sha256>.erofs.zst (sha256: of that
# file), and <out dir>/<name>.json, what registering it takes: `{file, sha256, verity: {root_hash, salt, data_blocks}}`.
l4es_pack() {
  local root=$1 name=$2 out=$3 image=$L4ES_WORK/$2.erofs size data_blocks salt root_hash sha file
  mkdir -p "$out"
  # (-T0: every timestamp the epoch, so one tree makes one image)
  $sudo mkfs.erofs --quiet -zlz4hc -b4096 -T0 -Lsbxsystem "$image" "$root"
  $sudo chown "$(id -u):$(id -g)" "$image"
  size=$(stat -c %s "$image")
  [ $((size % 4096)) -eq 0 ] || { echo "l4es_pack: $name is not whole 4 KiB blocks ($size bytes)" >&2; return 1; }
  data_blocks=$((size / 4096))
  salt=$(sha256sum "$image" | cut -d' ' -f1)
  root_hash=$(veritysetup format --no-superblock --hash=sha256 --data-block-size=4096 --hash-block-size=4096 \
    --data-blocks="$data_blocks" --hash-offset="$size" --salt="$salt" "$image" "$image" \
    | sed -n 's/^Root hash:[[:space:]]*//p')
  [ "${#root_hash}" -eq 64 ] || { echo "l4es_pack: veritysetup gave $name no root hash" >&2; return 1; }
  veritysetup verify --no-superblock --hash=sha256 --data-block-size=4096 --hash-block-size=4096 \
    --data-blocks="$data_blocks" --hash-offset="$size" --salt="$salt" "$image" "$image" "$root_hash"
  zstd -q -T0 -10 --content-size --rm "$image" -o "$image.zst"
  sha=$(sha256sum "$image.zst" | cut -d' ' -f1)
  file=$name-$sha.erofs.zst
  mv "$image.zst" "$out/$file"
  printf '{"file":"l4es/%s","sha256":"%s","verity":{"root_hash":"%s","salt":"%s","data_blocks":%d}}\n' \
    "$file" "$sha" "$root_hash" "$salt" "$data_blocks" > "$out/$name.json"
  cat "$out/$name.json"
}
