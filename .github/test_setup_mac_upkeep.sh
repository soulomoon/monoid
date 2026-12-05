#!/bin/sh
# Deterministic tests for .github/actions/setup-mac/upkeep.sh.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
upkeep="$repo/.github/actions/setup-mac/upkeep.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-setup-mac-upkeep.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

fake_home="$tmp/home"
fake_checkout="$tmp/checkout"
fake_tmpdir="$tmp/tmpdir"
fake_systmp_real="$tmp/private-tmp"
fake_systmp_link="$tmp/tmp-link"
fake_simtmp="$tmp/simtmp"
mkdir -p "$fake_home" "$fake_checkout" "$fake_tmpdir" "$fake_systmp_real" "$fake_simtmp"
ln -s "$fake_systmp_real" "$fake_systmp_link"

# 1. Pion CAS: upkeep delegates exclusively to `pionc cache prune` and never directly unlinks index.tsv.lock or objects.
mkdir -p "$fake_home/.cache/pion/cas/obj" "$fake_home/.cache/pion/cas/pins"
: > "$fake_home/.cache/pion/cas/index.tsv.lock"
: > "$fake_home/.cache/pion/cas/obj/pinned.o"
touch -t 202001010000 "$fake_home/.cache/pion/cas/index.tsv.lock" "$fake_home/.cache/pion/cas/obj/pinned.o"
prune_log="$tmp/pionc-prune.log"
fake_pionc="$tmp/fake-pionc"
cat > "$fake_pionc" <<EOF
#!/bin/sh
printf '%s|%s|%s\n' "\${PION_CACHE_DIR:-}" "\${PION_CACHE_MAX_MB:-}" "\$*" >> "$prune_log"
EOF
chmod +x "$fake_pionc"

# 2. Shared versioned toolchains, git checkouts, and completed Hermes frameworks are untouched by job-start upkeep
#    even when old (and even if TMPDIR is unwritable), preventing cross-runner TOCTOU deletion.
sha_old="3333333333333333333333333333333333333333"
rev_old="cccccccccccccccccccccccccccccccccccccccc"
mkdir -p "$fake_home/.cache/pion-station-toolchain/$sha_old" \
         "$fake_home/.cache/pion/git/checkouts/$rev_old" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/A" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
         "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" \
         "$fake_home/Library/Caches/stillfail-build/station-ts/node"
: > "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h"
ln -s A "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
: > "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"
touch -h -t 202001010000 "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/Library/Frameworks/macosx/hermes.framework/Versions/Current"
touch -t 202001010000 \
  "$fake_home/.cache/pion-station-toolchain/$sha_old" \
  "$fake_home/.cache/pion/git/checkouts/$rev_old" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4" \
  "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" \
  "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin"

# 3. Timed-out /tmp/sft-* behind a Darwin-style symlink root (UPKEEP_TMP_ROOT -> private-tmp) and $TMPDIR/selfhost-side-*.
mkdir -p "$fake_systmp_real/sft-old" "$fake_systmp_real/sft-fresh" \
         "$fake_tmpdir/selfhost-side-old" "$fake_tmpdir/selfhost-side-fresh"
touch -t 202001010000 "$fake_systmp_real/sft-old" "$fake_tmpdir/selfhost-side-old"

HOME="$fake_home" \
TMPDIR="$fake_tmpdir" \
UPKEEP_TMP_ROOT="$fake_systmp_link" \
UPKEEP_SIM_VAR_TMP="$fake_simtmp" \
UPKEEP_SKIP_SIMCTL=1 \
UPKEEP_PIONC="$fake_pionc" \
  sh "$upkeep" "$fake_checkout" >/dev/null

[ -f "$fake_home/.cache/pion/cas/index.tsv.lock" ] || fail "upkeep must never delete Pion CAS index.tsv.lock"
[ -f "$fake_home/.cache/pion/cas/obj/pinned.o" ] || fail "upkeep must never directly delete Pion CAS objects"
grep -qxF "$fake_home/.cache/pion/cas|2048|cache prune" "$prune_log" || fail "upkeep must invoke pionc cache prune with PION_CACHE_DIR and PION_CACHE_MAX_MB"

[ -d "$fake_home/.cache/pion-station-toolchain/$sha_old" ] || fail "shared Pion toolchain dir must stay untouched during job-start upkeep"
[ -d "$fake_home/.cache/pion/git/checkouts/$rev_old" ] || fail "shared Pion git checkout dir must stay untouched during job-start upkeep"
[ -f "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4/destroot/include/hermes/hermes.h" ] || fail "completed Hermes framework must remain intact"
[ -f "$fake_home/Library/Caches/stillfail-build/station-ts/node/old.bin" ] || fail "station-ts build cache must remain intact"
[ ! -e "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ab12cd" ] || fail "old abandoned hermes-apple mktemp dir should be removed"
[ -d "$fake_home/Library/Caches/stillfail-build/hermes-apple-0.81.4.ef3456" ] || fail "fresh hermes-apple mktemp dir should be kept"

[ ! -e "$fake_systmp_real/sft-old" ] || fail "old sft-* behind symlinked /tmp root should be removed"
[ -e "$fake_systmp_real/sft-fresh" ] || fail "fresh sft-* should be kept"
[ ! -e "$fake_tmpdir/selfhost-side-old" ] || fail "old selfhost-side-* should be removed"
[ -e "$fake_tmpdir/selfhost-side-fresh" ] || fail "fresh selfhost-side-* should be kept"

echo "setup-mac upkeep test ok"
