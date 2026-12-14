#!/usr/bin/env bash
# Pre-waiter for pion-station.yml and pion-station-main.yml: waits for same-SHA
# pipeline.yml (and on main, main-natives-linux.yml) native builds of the given
# <part>:<target> specs before downstream test/build jobs fan out.
#
# Usage: bash scripts/wait-shell.sh <part:target>...
# Expects JOB_END, GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, and GH_TOKEN.
#
# All network probes (both `native.ts missing` and `gh api`) share a single hard
# cap at JOB_END - 11 so an outer `with-timeout.sh @$((JOB_END - 5))` never kills
# an active handoff with exit 124.
#
# Exit policy (consistent across settled and deadline exits, on main and branches):
# - All watched targets published/settled with zero failures -> exit 0.
# - Deadline reached with zero failures and EVERY still-missing target actively
#   building (`in_progress` or `completed success` awaiting propagation) -> exit 0
#   (clean handoff to downstream jobs).
# - Any watched target permanently failed/cancelled/unplanned without publishing,
#   or deadline reached while any still-missing target is still queued -> exit 1
#   (fail fast instead of fanning out doomed downstream jobs).
# The acquisition scripts and pion-station source these helpers. The waiter below bounds API calls by JOB_END.
pipeline_run() {
  local head="${PIPELINE_HEAD_SHA:-${GITHUB_SHA:-}}" query select_run
  query="actions/workflows/pipeline.yml/runs?head_sha=$head"
  if [ "$GITHUB_REF" = refs/heads/main ]; then
    # Only a push publishes. A cancelled push lets the waiter look for a newer push on main.
    query+="&event=push"
    select_run='([.workflow_runs[]? | select(.conclusion != "cancelled")][0] // .workflow_runs[0])'
  elif [ "${GITHUB_EVENT_NAME:-}" = merge_group ] && [[ "${GITHUB_REF:-}" == refs/heads/gh-readonly-queue/* ]]; then
    query+="&event=merge_group"
    select_run='([.workflow_runs[]? | select(.conclusion != "cancelled" and .conclusion != "skipped")][0])'
  else
    # A draft can leave a skipped run at the same head before ready_for_review.
    select_run='[.workflow_runs[]? | select((.event == "pull_request" or .event == "push") and .conclusion != "cancelled" and .conclusion != "skipped")][0]'
  fi
  api "$query&per_page=10" "$select_run | $1"
}

shell_artifact() {
  local run=$1 target=$2 state=$3 deadline=$4 attempt art
  # Job completion can precede the artifact index. Allow two short retries only after success.
  for attempt in 1 2 3; do
    [ "$(date +%s)" -lt "$deadline" ] || break
    art="$(api "actions/runs/$run/artifacts?per_page=100" '.artifacts[]? | select(.expired | not) | .name' |
      grep -m1 -E "^natives-$target-shell-[a-f0-9]{40}$" || true)"
    if [ -n "$art" ]; then echo "$art"; break; fi
    [ "$state" = "completed success" ] && [ "$attempt" -lt 3 ] && [ $((deadline - $(date +%s))) -gt 2 ] || break
    sleep 2
  done
}
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  api() { gh api "repos/$GITHUB_REPOSITORY/$1" --jq "$2"; }
  return 0
fi

set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: wait-shell.sh <part:target>..." >&2
  exit 2
fi
: "${JOB_END:?JOB_END must be set}"

poll_sleep="${WAIT_SHELL_POLL_SLEEP:-15}"
no_run_grace="${WAIT_SHELL_NO_RUN_GRACE:-25}"
reserve="${WAIT_SHELL_RESERVE:-16}"
for val in "$poll_sleep" "$no_run_grace" "$reserve"; do
  if ! [[ "$val" =~ ^[0-9]+$ ]]; then
    echo "wait-shell: invalid numeric setting: $val" >&2
    exit 2
  fi
done

deadline=$(( JOB_END - reserve ))
# Hard ceiling shared by every probe (6 s before outer JOB_END - 5, covering with-timeout.sh's 5 s grace).
probe_cap=$(( JOB_END - 11 ))

run_bounded() {
  if [ "$(date +%s)" -ge "$probe_cap" ]; then
    return 124
  fi
  if [ -f scripts/with-timeout.sh ]; then
    bash scripts/with-timeout.sh "@$probe_cap" "$@"
  else
    "$@"
  fi
}

api() { run_bounded gh api "repos/$GITHUB_REPOSITORY/$1" --jq "$2"; }

slot_of() {
  case "$1" in
    shell-station) echo "shell" ;;
    mesh) echo "mesh" ;;
    rescue) echo "rescue" ;;
    *) echo "other" ;;
  esac
}

pipe_job_state() {
  local json="$1" part="$2" target="$3" slot
  slot="$(slot_of "$part")"
  printf '%s' "$json" | jq -r \
    --arg a "natives-build ($target · $slot)" \
    --arg b "natives-build ($target)" \
    --arg a_host "natives-build-linux ($target · $slot)" \
    --arg b_host "natives-build-linux ($target)" \
    --arg part "$part" \
    'def pick(xs):
       xs | map("\(.status) \(.conclusion // "")")
          | (map(select(. == "completed success"))[0]
             // map(select(startswith("completed ") and . != "completed skipped"))[0]
             // map(select(startswith("in_progress ")))[0]
             // .[0] // empty);
     ([.jobs[]? | select(.name == $a or .name == $a_host)] as $dedicated
      | if ($dedicated | length) > 0 then pick($dedicated)
        elif $part == "shell-station" then empty
        else pick([.jobs[]? | select(.name == $b or .name == $b_host)]) end)' 2>/dev/null || true
}

main_pub_job_state() {
  local json="$1" part="$2" target="$3" slot
  slot="$(slot_of "$part")"
  printf '%s' "$json" | jq -r \
    --arg a "publish ($target · $slot)" \
    '[.jobs[]? | select(.name == $a) | "\(.status) \(.conclusion // "")"]
     | (map(select(. == "completed success"))[0]
        // map(select(startswith("completed ") and . != "completed skipped"))[0]
        // map(select(startswith("in_progress ")))[0]
        // .[0] // empty)' 2>/dev/null || true
}

spec_is_building() {
  local pst="$1" mst="$2"
  case "$pst" in "in_progress "*|"completed success") return 0 ;; esac
  case "$mst" in "in_progress "*|"completed success") return 0 ;; esac
  return 1
}

all_specs_building() {
  local pjson="$1" mjson="$2"
  shift 2
  local spec part target pst mst
  for spec in "$@"; do
    part="${spec%%:*}"
    target="${spec#*:}"
    pst=""
    mst=""
    [ -n "$pjson" ] && pst="$(pipe_job_state "$pjson" "$part" "$target")"
    [ -n "$mjson" ] && mst="$(main_pub_job_state "$mjson" "$part" "$target")"
    if ! spec_is_building "$pst" "$mst"; then
      echo 0
      return 0
    fi
  done
  echo 1
}

if ! missing="$(run_bounded node scripts/native.ts missing "$@")"; then
  echo "warning: initial native.ts missing failed; watching all requested targets"
  missing="$(printf '%s\n' "$@")"
fi
if [ -z "$missing" ]; then
  echo "all watched native targets already published"
  exit 0
fi

remaining=()
for spec in $missing; do
  remaining+=("$spec")
done
echo "waiting for same-SHA native targets: ${remaining[*]}"

t0=$SECONDS
tick=0
pipe_run=""
pipe_status=""
pipe_conclusion=""
mn_run=""
mn_status=""
mn_conclusion=""
all_remaining_building=0
has_complete_obs=0
last_pipe_jobs_json=""
last_mn_jobs_json=""

while :; do
  now=$(date +%s)
  if [ "$now" -ge "$deadline" ]; then
    break
  fi

  if [ "$GITHUB_REF" = refs/heads/main ] && [ "$tick" -gt 0 ]; then
    rc=0
    missing_now="$(run_bounded node scripts/native.ts missing "${remaining[@]}")" || rc=$?
    if [ "$rc" -eq 124 ]; then
      break
    fi
    if [ "$rc" -eq 0 ]; then
      if [ -z "$missing_now" ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      filtered=()
      for spec in "${remaining[@]}"; do
        if printf '%s\n' "$missing_now" | grep -qx "$spec"; then
          filtered+=("$spec")
        fi
      done
      if [ "${#filtered[@]}" -eq 0 ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      remaining=("${filtered[@]}")
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      break
    fi
  fi

  # Refresh pipeline.yml run metadata (re-queried if not yet found or still active).
  if [ -z "$pipe_run" ] || [ "$pipe_status" != completed ]; then
    rc=0
    pipe_info="$(pipeline_run '"\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null)" || rc=$?
    [ "$rc" -eq 124 ] && break
    read -r p_id p_st p_con <<< "${pipe_info:-}"
    if [ -n "${p_id:-}" ]; then
      pipe_run="$p_id"
      pipe_status="${p_st:-}"
      pipe_conclusion="${p_con:-}"
    elif [ "$rc" -eq 0 ] && [ "$GITHUB_REF" != refs/heads/main ]; then
      pipe_run="" pipe_status="" pipe_conclusion=""
    fi
  fi

  pipe_jobs_json=""
  natives_state=""
  if [ -n "$pipe_run" ]; then
    rc=0
    pipe_jobs_json="$(run_bounded gh api "repos/$GITHUB_REPOSITORY/actions/runs/$pipe_run/jobs?per_page=100" 2>/dev/null)" || rc=$?
    [ "$rc" -eq 124 ] && break
    natives_state="$(printf '%s' "$pipe_jobs_json" | jq -r '[.jobs[]? | select(.name == "natives") | "\(.status) \(.conclusion // "")"][0] // empty' 2>/dev/null || true)"
  fi

  if [ "$GITHUB_REF" = refs/heads/main ]; then
    if [ -z "$mn_run" ] || [ "$mn_status" != completed ]; then
      rc=0
      mn_info="$(api "actions/workflows/main-natives-linux.yml/runs?head_sha=$GITHUB_SHA&event=push&per_page=1" \
        '.workflow_runs[0] | "\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null)" || rc=$?
      [ "$rc" -eq 124 ] && break
      read -r m_id m_st m_con <<< "${mn_info:-}"
      if [ -n "${m_id:-}" ]; then
        mn_run="$m_id"
        mn_status="${m_st:-}"
        mn_conclusion="${m_con:-}"
      fi
    fi

    mn_jobs_json=""
    if [ -n "$mn_run" ]; then
      rc=0
      mn_jobs_json="$(run_bounded gh api "repos/$GITHUB_REPOSITORY/actions/runs/$mn_run/jobs?per_page=100" 2>/dev/null)" || rc=$?
      [ "$rc" -eq 124 ] && break
    fi

    # On main, native archives are content-addressed: a non-native commit B pushed right after
    # a native commit A shares A's content key without triggering its own main-natives-linux run,
    # and B's queued pipeline.yml run can be superseded/cancelled by a later push C while A's
    # main-natives-linux or pipeline run is still actively publishing that key. Fall back to
    # active branch=main runs (never sticky-pinned across ticks) when same-SHA builders are absent
    # or superseded-cancelled.
    eff_pipe_run="$pipe_run"
    eff_pipe_status="$pipe_status"
    eff_pipe_jobs_json="$pipe_jobs_json"
    eff_natives_state="$natives_state"
    if [ -n "$pipe_run" ] && [ "$pipe_status" = completed ] && [ "$pipe_conclusion" = cancelled ]; then
      rc=0
      fb_pipe_info="$(api "actions/workflows/pipeline.yml/runs?branch=main&event=push&per_page=5" \
        '[.workflow_runs[]? | select(.status != "completed")] | (map(select(.status == "in_progress"))[0] // .[0]) | "\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null)" || rc=$?
      [ "$rc" -eq 124 ] && break
      read -r fp_id fp_st fp_con <<< "${fb_pipe_info:-}"
      if [ -n "${fp_id:-}" ] && [ "${fp_st:-}" != completed ]; then
        eff_pipe_run="$fp_id"
        eff_pipe_status="$fp_st"
        rc=0
        eff_pipe_jobs_json="$(run_bounded gh api "repos/$GITHUB_REPOSITORY/actions/runs/$eff_pipe_run/jobs?per_page=100" 2>/dev/null)" || rc=$?
        [ "$rc" -eq 124 ] && break
        eff_natives_state="$(printf '%s' "$eff_pipe_jobs_json" | jq -r '[.jobs[]? | select(.name == "natives") | "\(.status) \(.conclusion // "")"][0] // empty' 2>/dev/null || true)"
      fi
    fi

    eff_mn_run="$mn_run"
    eff_mn_status="$mn_status"
    eff_mn_jobs_json="$mn_jobs_json"
    eff_mn_plan_state=""
    if [ -z "$eff_mn_run" ]; then
      rc=0
      fb_mn_lines="$(api "actions/workflows/main-natives-linux.yml/runs?branch=main&per_page=5" \
        '.workflow_runs[]? | select(.status != "completed") | "\(.id // "") \(.status // "") \(.conclusion // "")"' 2>/dev/null)" || rc=$?
      [ "$rc" -eq 124 ] && break
      fb_jobs_parts=()
      fb_any_planning=0
      fb_timed_out=0
      while read -r fm_id fm_st _; do
        [ -n "${fm_id:-}" ] && [ "${fm_st:-}" != completed ] || continue
        case "$fm_id" in ''|*[!0-9]*) continue ;; esac
        [ -z "$eff_mn_run" ] && eff_mn_run="$fm_id"
        eff_mn_status="$fm_st"
        rc=0
        one_json="$(run_bounded gh api "repos/$GITHUB_REPOSITORY/actions/runs/$fm_id/jobs?per_page=100" 2>/dev/null)" || rc=$?
        if [ "$rc" -eq 124 ]; then
          fb_timed_out=1
          break
        fi
        if [ -n "$one_json" ]; then
          fb_jobs_parts+=("$one_json")
          one_plan="$(printf '%s' "$one_json" | jq -r '[.jobs[]? | select(.name == "plan") | "\(.status) \(.conclusion // "")"][0] // empty' 2>/dev/null || true)"
          case "$one_plan" in
            completed*) ;;
            *) fb_any_planning=1 ;;
          esac
        else
          fb_any_planning=1
        fi
      done <<< "${fb_mn_lines:-}"
      [ "$fb_timed_out" -eq 1 ] && break
      if [ "${#fb_jobs_parts[@]}" -gt 0 ]; then
        eff_mn_jobs_json="$(printf '%s\n' "${fb_jobs_parts[@]}" | jq -s '{jobs: map(.jobs // []) | add}' 2>/dev/null || true)"
      fi
      if [ "${#fb_jobs_parts[@]}" -gt 0 ] && [ "$fb_any_planning" -eq 0 ]; then
        eff_mn_plan_state="completed success"
      fi
    elif [ -n "$eff_mn_jobs_json" ]; then
      eff_mn_plan_state="$(printf '%s' "$eff_mn_jobs_json" | jq -r '[.jobs[]? | select(.name == "plan") | "\(.status) \(.conclusion // "")"][0] // empty' 2>/dev/null || true)"
    fi

    if [ -z "$eff_pipe_run" ] && [ -z "$eff_mn_run" ] && [ $((SECONDS - t0)) -ge "$no_run_grace" ]; then
      echo "no same-SHA pipeline or main-natives-linux run found after $((SECONDS - t0)) s (e.g. workflow_dispatch); continuing"
      exit 0
    fi

    tick_all_building=1
    any_pending=0
    dead_specs=()
    for spec in "${remaining[@]}"; do
      part="${spec%%:*}"
      target="${spec#*:}"
      pst=""
      mst=""
      pst_same=""
      mst_same=""
      [ -n "$eff_pipe_jobs_json" ] && pst="$(pipe_job_state "$eff_pipe_jobs_json" "$part" "$target")"
      [ -n "$eff_mn_jobs_json" ] && mst="$(main_pub_job_state "$eff_mn_jobs_json" "$part" "$target")"
      [ -n "$pipe_jobs_json" ] && pst_same="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
      [ -n "$mn_jobs_json" ] && mst_same="$(main_pub_job_state "$mn_jobs_json" "$part" "$target")"
      # Only same-SHA in_progress builders prove our exact content key is being built and may
      # authorize a clean handoff at deadline. Active cross-SHA branch=main runs keep us polling
      # native.ts missing (via pipe_alive/mn_alive), but never authorize blind handoff while missing.
      spec_building=0
      if spec_is_building "$pst_same" "$mst_same"; then
        spec_building=1
      else
        tick_all_building=0
      fi
      # Check whether either workflow still has an active or queued chance to build this spec.
      pipe_alive=0
      if [ -n "$eff_pipe_run" ] && [ "$eff_pipe_status" != completed ]; then
        case "$pst" in
          completed*) ;;
          *)
            case "$eff_natives_state" in
              completed*) ;;
              *) pipe_alive=1 ;;
            esac ;;
        esac
      fi
      mn_alive=0
      if [ -n "$eff_mn_run" ] && [ "$eff_mn_status" != completed ]; then
        case "$mst" in
          completed*) ;;
          "")
            case "$eff_mn_plan_state" in
              completed*) ;;
              *) mn_alive=1 ;;
            esac ;;
          *) mn_alive=1 ;;
        esac
      elif [ -z "$eff_mn_run" ] && [ $((SECONDS - t0)) -lt "$no_run_grace" ]; then
        mn_alive=1
      fi
      if [ "$spec_building" -eq 1 ] || [ "$pipe_alive" -eq 1 ] || [ "$mn_alive" -eq 1 ]; then
        any_pending=1
      else
        dead_specs+=("$spec")
      fi
    done

    if [ "$any_pending" -eq 0 ]; then
      rc=0
      missing_final="$(run_bounded node scripts/native.ts missing "${remaining[@]}")" || rc=$?
      if [ "$rc" -eq 0 ] && [ -z "$missing_final" ]; then
        echo "(all watched native targets published after $((SECONDS - t0)) s)"
        exit 0
      fi
      echo "::error::same-SHA builders finished without publishing ${remaining[*]} (pipeline=${pipe_run:-none}:${pipe_status:-none}/${pipe_conclusion:-none}, main-natives-linux=${mn_run:-none}:${mn_status:-none}/${mn_conclusion:-none})"
      exit 1
    fi
    if [ "${#dead_specs[@]}" -gt 0 ]; then
      # One or more watched targets already failed permanently across both workflows while others
      # are still building: verify whether those dead targets actually landed before failing fast.
      rc=0
      missing_dead="$(run_bounded node scripts/native.ts missing "${dead_specs[@]}")" || rc=$?
      [ "$rc" -eq 124 ] && { all_remaining_building=0; break; }
      if [ "$rc" -eq 0 ]; then
        if [ -n "$missing_dead" ]; then
          echo "::error::same-SHA builders failed/cancelled without publishing ${dead_specs[*]} (pipeline=${pipe_run:-none}:${pipe_status:-none}/${pipe_conclusion:-none}, main-natives-linux=${mn_run:-none}:${mn_status:-none}/${mn_conclusion:-none}); failing fast"
          exit 1
        fi
        # All dead_specs are already published; prune them from remaining and recompute with spec_is_building.
        kept=()
        for spec in "${remaining[@]}"; do
          if ! printf '%s\n' "${dead_specs[@]}" | grep -qx "$spec"; then
            kept+=("$spec")
          fi
        done
        if [ "${#kept[@]}" -eq 0 ]; then
          echo "(all watched native targets published after $((SECONDS - t0)) s)"
          exit 0
        fi
        remaining=("${kept[@]}")
        tick_all_building="$(all_specs_building "$pipe_jobs_json" "$mn_jobs_json" "${remaining[@]}")"
      fi
    fi
    all_remaining_building="$tick_all_building"
    has_complete_obs=1
    last_pipe_jobs_json="$pipe_jobs_json"
    last_mn_jobs_json="$mn_jobs_json"
  else
    # PR branch: wait for same-SHA pipeline.yml natives-build receipt artifacts.
    if [ -n "$pipe_run" ]; then
      any_non_queued=0
      for spec in "${remaining[@]}"; do
        part="${spec%%:*}"
        target="${spec#*:}"
        pst="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
        case "$pst" in
          "in_progress "*|completed*) any_non_queued=1 ;;
        esac
      done
      arts_json=""
      if [ "$any_non_queued" -eq 1 ]; then
        rc=0
        arts_json="$(run_bounded gh api "repos/$GITHUB_REPOSITORY/actions/runs/$pipe_run/artifacts?per_page=100" 2>/dev/null)" || rc=$?
        [ "$rc" -eq 124 ] && break
      fi
      next_remaining=()
      bad_specs=()
      tick_all_building=1
      for spec in "${remaining[@]}"; do
        part="${spec%%:*}"
        target="${spec#*:}"
        slot="$(slot_of "$part")"
        pst="$(pipe_job_state "$pipe_jobs_json" "$part" "$target")"
        art=""
        if [ -n "$arts_json" ]; then
          # A PR run is indexed by head SHA but names receipts after its synthetic merge commit.
          art="$(printf '%s' "$arts_json" | jq -r \
            --arg slot "natives-$target-$slot-" --arg prefix "natives-$target-" --arg part "$part" \
            '[.artifacts[]? | select(.expired | not) | .name
              | select(.[-40:] | test("^[a-f0-9]{40}$"))
              | select(.[0:-40] == $slot or ($part != "shell-station" and .[0:-40] == $prefix))][0] // empty' 2>/dev/null || true)"
        fi
        if [ -n "$art" ] || [ "$pst" = "completed success" ]; then
          continue
        fi
        case "$pst" in
          completed*)
            bad_specs+=("$spec") ;;
          "in_progress "*)
            next_remaining+=("$spec") ;;
          *)
            if [ "$pipe_status" = completed ]; then
              bad_specs+=("$spec")
            else
              case "$natives_state" in
                completed*)
                  bad_specs+=("$spec") ;;
                *)
                  tick_all_building=0
                  next_remaining+=("$spec") ;;
              esac
            fi ;;
        esac
      done
      if [ "${#bad_specs[@]}" -gt 0 ]; then
        # Confirm each failed/unplanned target is still genuinely missing before failing fast:
        # main may have published the same content key while this PR waited, causing pipeline.yml
        # to rightly skip natives (`completed skipped`).
        rc=0
        missing_bad="$(run_bounded node scripts/native.ts missing "${bad_specs[@]}")" || rc=$?
        [ "$rc" -eq 124 ] && { all_remaining_building=0; break; }
        if [ "$rc" -ne 0 ] || [ -n "$missing_bad" ]; then
          still_bad="${missing_bad:-${bad_specs[*]}}"
          still_bad="$(printf '%s' "$still_bad" | tr '\n' ' ' | sed 's/ *$//')"
          echo "::error::same-SHA pipeline did not build still-missing $still_bad (run $pipe_run, natives=${natives_state:-none}); failing fast instead of fanning out doomed downstream jobs"
          exit 1
        fi
      fi
      if [ "${#next_remaining[@]}" -eq 0 ]; then
        echo "(all watched native targets settled after $((SECONDS - t0)) s: run $pipe_run)"
        exit 0
      fi
      remaining=("${next_remaining[@]}")
      all_remaining_building="$tick_all_building"
      has_complete_obs=1
      last_pipe_jobs_json="$pipe_jobs_json"
      last_mn_jobs_json=""
    elif [ $((SECONDS - t0)) -ge "$no_run_grace" ]; then
      echo "no same-SHA pipeline run found after $((SECONDS - t0)) s (e.g. workflow_dispatch); continuing"
      exit 0
    fi
  fi

  tick=$((tick + 1))
  rem=$(( deadline - $(date +%s) ))
  if [ "$rem" -le 0 ]; then
    break
  fi
  [ "$rem" -gt "$poll_sleep" ] && rem=$poll_sleep
  sleep "$rem"
done

# Bounded final publication check (both main and PR branches) under shared probe_cap (JOB_END - 11):
# confirm what downstream still lacks and recompute handoff readiness against that narrowed set.
rc=0
missing_final="$(run_bounded node scripts/native.ts missing "${remaining[@]}" 2>/dev/null)" || rc=$?
if [ "$rc" -eq 0 ]; then
  if [ -z "$missing_final" ]; then
    echo "(all watched native targets published after $((SECONDS - t0)) s)"
    exit 0
  fi
  filtered=()
  for spec in "${remaining[@]}"; do
    if printf '%s\n' "$missing_final" | grep -qx "$spec"; then
      filtered+=("$spec")
    fi
  done
  if [ "${#filtered[@]}" -eq 0 ]; then
    echo "(all watched native targets published after $((SECONDS - t0)) s)"
    exit 0
  fi
  remaining=("${filtered[@]}")
  if [ "$has_complete_obs" -eq 1 ]; then
    all_remaining_building="$(all_specs_building "$last_pipe_jobs_json" "$last_mn_jobs_json" "${remaining[@]}")"
  fi
fi

if [ "$all_remaining_building" -eq 1 ]; then
  echo "wait-shell reached job budget while upstream build is in_progress; handing off cleanly to downstream jobs"
  exit 0
fi

echo "::error::wait-shell reached job budget without all missing targets actively building: ${remaining[*]} (pipeline=${pipe_run:-none}:${pipe_status:-none}/${pipe_conclusion:-none}, main-natives-linux=${mn_run:-none}:${mn_status:-none}/${mn_conclusion:-none}); failing fast instead of fanning out doomed downstream jobs"
exit 1
