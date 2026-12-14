#!/usr/bin/env bash
# Acquire shell-station:<target> for pion-station-main.yml jobs, waiting for same-SHA
# pipeline.yml natives when the prebuilt archive is not yet published.
#
# Usage: bash scripts/acquire-shell-station.sh <target> <reserve-seconds>
# Expects JOB_END, RUNNER_TEMP, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, and GH_TOKEN.
# Writes STILLFAIL_NATIVE_INBOX=<inbox> to GITHUB_ENV when GITHUB_ENV is set.
set -euo pipefail

target="${1:?usage: acquire-shell-station.sh <target> <reserve-seconds>}"
reserve="${2:?usage: acquire-shell-station.sh <target> <reserve-seconds>}"
if ! [[ "$reserve" =~ ^[0-9]+$ ]]; then
  echo "acquire-shell-station: invalid reserve seconds: $reserve" >&2
  exit 2
fi
: "${JOB_END:?JOB_END must be set}"

inbox="${RUNNER_TEMP:-/tmp}/natives"
mkdir -p "$inbox"
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "STILLFAIL_NATIVE_INBOX=$inbox" >> "$GITHUB_ENV"
fi

shell_key="$(node scripts/native.ts key shell-station "$target")"
shell_asset="shell-station-$target-$shell_key.tar.gz"
missing_shell="$(node scripts/native.ts missing "shell-station:$target")"
run="" natives_state=""
if [ -n "$missing_shell" ]; then
  echo "shell-station:$target not published yet; waiting for same-SHA pipeline natives"
  source scripts/wait-shell.sh
  t0=$SECONDS
  deadline=$(( JOB_END - reserve ))
  poll_sleep="${ACQUIRE_POLL_SLEEP:-15}"
  if ! [[ "$poll_sleep" =~ ^[0-9]+$ ]]; then
    echo "acquire-shell-station: invalid ACQUIRE_POLL_SLEEP: $poll_sleep" >&2
    exit 2
  fi
  tick=0
  while :; do
    if [ "$GITHUB_REF" = refs/heads/main ] && [ "$tick" -gt 0 ]; then
      missing_shell="$(node scripts/native.ts missing "shell-station:$target")"
      [ -z "$missing_shell" ] && break
    fi
    [ "$(date +%s)" -ge "$deadline" ] && break
    [ -n "$run" ] || run="$(pipeline_run '.id // empty' || true)"
    if [ -n "$run" ]; then
      natives_state="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs?per_page=100" --jq '[.jobs[] | select(.name == "natives-build-linux ('"$target"' · shell)" or .name == "natives-build-linux ('"$target"')" or .name == "natives-build ('"$target"' · shell)" or .name == "natives-build ('"$target"')" or .name == "natives") | "\(.status) \(.conclusion // "")"] | (map(select(. == "completed success"))[0] // map(select(startswith("completed ") and . != "completed skipped"))[0] // .[0] // empty)' || true)"
      if [ "$GITHUB_REF" != refs/heads/main ]; then
        shell_art=""
        case "$natives_state" in
          queued*) ;;
          *) shell_art="$(shell_artifact "$run" "$target" "$natives_state" "$deadline")" ;;
        esac
        if [ -n "$shell_art" ]; then
          [ "$(date +%s)" -ge "$deadline" ] && break
          artifact_sha="${shell_art##*-}"
          if gh run download "$run" -R "$GITHUB_REPOSITORY" -n "$shell_art" -D "$inbox" && \
             node scripts/native-handoff.mjs get "$inbox" "$artifact_sha" --targets "$target" && \
             [ -f "$inbox/$shell_asset" ]; then
            echo "(restored $shell_asset from $shell_art after $((SECONDS - t0)) s: run $run)"
            break
          fi
          rm -rf "$inbox" && mkdir -p "$inbox"
        fi
        case "$natives_state" in
          completed*) break ;;
        esac
      else
        case "$natives_state" in
          completed*)
            missing_shell="$(node scripts/native.ts missing "shell-station:$target")"
            break ;;
        esac
      fi
    elif [ $((SECONDS - t0)) -ge 25 ]; then
      break
    fi
    rem=$(( deadline - $(date +%s) ))
    [ "$rem" -le 0 ] && break
    [ "$rem" -gt "$poll_sleep" ] && rem=$poll_sleep
    sleep "$rem"
    tick=$(( tick + 1 ))
  done
  missing_shell="$(node scripts/native.ts missing "shell-station:$target")"
fi
[ -f "$inbox/$shell_asset" ] && missing_shell=""
if [ -n "$missing_shell" ]; then
  echo "::error::shell-station:$target ($shell_key) is not prebuilt and same-SHA pipeline natives did not provide it (run=${run:-none}, state=${natives_state:-none})."
  exit 1
fi
