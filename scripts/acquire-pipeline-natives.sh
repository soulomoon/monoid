#!/usr/bin/env bash
# Acquire a branch's own builds of native parts other than shell-station (mesh, launcher, …) for
# pion-station-main.yml jobs: when the release lacks a part at this commit's source key (a branch that changed
# station/native/<part>), wait for the same-SHA pipeline.yml run's natives-build slot artifacts (`natives-<target>-mesh-`,
# `-other-`, `-rescue-`, the default slot) and restore that part's archive from them, as acquire-shell-station.sh does
# for the shell. Main publishes by key, so it never waits here.
#
# Usage: bash scripts/acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...
# Expects JOB_END, RUNNER_TEMP, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, and GH_TOKEN. Archives land in <out-dir>
# (never the shell's inbox, which acquire-shell-station.sh may clear while both run): copy them into
# $STILLFAIL_NATIVE_INBOX before `native.ts ensure`. A part not restored by the deadline is left to `ensure`, whose
# error says what is missing, except for `runner` and `launcher` on Linux x64: built here with cargo for this job's
# tests alone (never published), as these jobs have no cargo-zigbuild, and changes to station/native/{runner,launcher}
# are published only once they merge (`launcher` builds locally in ~10 s immediately whenever still unpublished — on
# branches instead of waiting on pipeline.yml's queued natives-build-linux, and on main if still unpublished after
# wait-shell).
set -euo pipefail

target="${1:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
reserve="${2:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
out="${3:?usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>...}"
shift 3
if ! [[ "$reserve" =~ ^[0-9]+$ ]] || [ "$#" -eq 0 ]; then
  echo "usage: acquire-pipeline-natives.sh <target> <reserve-seconds> <out-dir> <part>..." >&2
  exit 2
fi
: "${JOB_END:?JOB_END must be set}"
mkdir -p "$out"

specs=()
for part in "$@"; do specs+=("$part:$target"); done
missing="$(node scripts/native.ts missing "${specs[@]}")"
[ -z "$missing" ] && exit 0
missing_specs=()
assets=()
for spec in $missing; do
  part="${spec%%:*}"
  missing_specs+=("$spec")
  assets+=("$part-$target-$(node scripts/native.ts key "$part" "$target").tar.gz")
done
lacking() {
  local a
  for a in "${assets[@]}"; do [ -f "$out/$a" ] || return 0; done
  return 1
}
# The runner's archive built here, as native.ts unpacks one: its file at the archive's root.
runner_here() {
  local i spec a
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = runner ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ] || ! command -v cargo >/dev/null 2>&1; then continue; fi
    echo "runner:$target not published nor handed over: building it here for this job alone"
    cargo build --release --locked --manifest-path station/native/runner/Cargo.toml &&
      tar -czf "$out/$a" -C station/native/runner/target/release stillfail-runner ||
      echo "::warning::runner:$target could not be built here"
  done
}
# The launcher's archive built here, as native.ts unpacks one: its file at the archive's root (debug build, ~10 s,
# matching station-host-portable and launcher-and-guards).
launcher_here() {
  local i spec a tmp target_dir
  target_dir="${CARGO_TARGET_DIR:-station/native/launcher/target}"
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = launcher ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ] || ! command -v cargo >/dev/null 2>&1; then continue; fi
    echo "launcher:$target not published nor handed over: building it here for this job alone"
    tmp="$out/.$a.tmp.$$"
    if cargo build --locked --manifest-path station/native/launcher/Cargo.toml --bin stillfail-station &&
       tar -czf "$tmp" -C "$target_dir/debug" stillfail-station; then
      mv -f "$tmp" "$out/$a"
    else
      rm -f "$tmp"
      echo "::warning::launcher:$target could not be built here"
    fi
  done
}
# stillfail-cli's archive built here, as native.ts unpacks one (pure Pion, a few seconds with the pinned pionc).
cli_here() {
  local i spec a tmp
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = cli ] || continue
    a="${assets[$i]}"
    [ -f "$out/$a" ] && continue
    if [ "$target" != linux-x64 ] || [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then continue; fi
    echo "cli:$target not published nor handed over: building it here for this job alone"
    tmp="$out/.$a.tmp.$$"
    mkdir -p "$tmp.d"
    # (with the pinned pionc alone, as native.ts builds it)
    if env -u PIONC -u PION_QBE -u PION_RT_DIR -u PION_REPO_URL -u PION_TOOLCHAIN_FILE -u ZIG_BIN -u CLI_HOST_CC PION_REQUIRE_PINNED=1 \
         bash pion/cli/scripts/build.sh linux-x64 "$tmp.d/stillfail-cli" && tar -czf "$tmp" -C "$tmp.d" stillfail-cli; then
      mv -f "$tmp" "$out/$a"
    else
      rm -f "$tmp"
      echo "::warning::cli:$target could not be built here"
    fi
    rm -rf "$tmp.d"
  done
}
# Build missing linux-x64 launcher locally right away (~10 s) on both branches and main (on main, wait-shell already
# waited for published launcher before this job started; if it is still unpublished, building locally avoids stalling
# 105 s and hitting the 3-minute job cap or missing cargo-zigbuild).
launcher_here
cli_here
lacking || exit 0
if [ "${GITHUB_REF:-}" = refs/heads/main ]; then
  non_runner=()
  for i in "${!missing_specs[@]}"; do
    spec="${missing_specs[$i]}"
    [ "${spec%%:*}" = runner ] && continue
    [ -f "$out/${assets[$i]}" ] && continue
    non_runner+=("$spec")
  done
  if [ "${#non_runner[@]}" -gt 0 ]; then
    echo "main: waiting for published $(echo "${non_runner[@]}")"
    deadline=$(( JOB_END - reserve ))
    poll_sleep="${ACQUIRE_POLL_SLEEP:-15}"
    if ! [[ "$poll_sleep" =~ ^[0-9]+$ ]]; then
      echo "acquire-pipeline-natives: invalid ACQUIRE_POLL_SLEEP: $poll_sleep" >&2
      exit 2
    fi
    t0=$SECONDS
    while [ "$(date +%s)" -lt "$deadline" ]; do
      rem=$(( deadline - $(date +%s) ))
      [ "$rem" -le 0 ] && break
      [ "$rem" -gt "$poll_sleep" ] && rem=$poll_sleep
      sleep "$rem"
      still_missing="$(node scripts/native.ts missing "${non_runner[@]}" 2>/dev/null || echo "${non_runner[*]}")"
      if [ -z "$still_missing" ]; then
        echo "(published ${non_runner[*]} after $((SECONDS - t0)) s)"
        break
      fi
    done
  fi
  runner_here
  exit 0
fi
echo "not published: $(echo $missing); restoring from the same-SHA pipeline's natives-build artifacts"
deadline=$(( JOB_END - reserve ))
t0=$SECONDS
run=""
taken=" "
while lacking && [ "$(date +%s)" -lt "$deadline" ]; do
  [ -n "$run" ] || run="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/pipeline.yml/runs?head_sha=$GITHUB_SHA&per_page=1" --jq '.workflow_runs[0].id // empty' || true)"
  if [ -n "$run" ]; then
    arts="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts?per_page=100" --jq '.artifacts[] | select(.expired | not) | .name' || true)"
    for slot in mesh other default rescue; do
      lacking || break
      if [ "$slot" = default ]; then art="natives-$target-$GITHUB_SHA"; else art="natives-$target-$slot-$GITHUB_SHA"; fi
      case "$taken" in *" $art "*) continue ;; esac
      printf '%s\n' "$arts" | grep -qx "$art" || continue
      dir="$out/.$slot"
      rm -rf "$dir" && mkdir -p "$dir"
      if gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$art" -D "$dir" && \
         node scripts/native-handoff.mjs get "$dir" "$GITHUB_SHA" --targets "$target"; then
        taken+="$art "
        for f in "$dir"/*.tar.gz; do
          if [ -e "$f" ] && [ ! -e "$out/${f##*/}" ]; then cp "$f" "$out/"; fi
        done
        echo "(restored $art after $((SECONDS - t0)) s: run $run)"
      fi
      rm -rf "$dir"
    done
  fi
  lacking || break
  sleep 5
done
if lacking; then
  echo "::warning::same-SHA pipeline natives for $(echo $missing) not found before the deadline (run=${run:-none})"
  runner_here
fi
exit 0
