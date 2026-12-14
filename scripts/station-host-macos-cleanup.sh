# Sourced by the three macOS station host jobs. Capture descendants before signaling
# any wrapper, since its children can outlive it and lose their original parent.
collect_tree() {
  local p=$1 child children
  [[ $p =~ ^[1-9][0-9]*$ ]] || return 0
  [[ $seen == *" $p "* ]] && return 0
  seen+="$p "
  children=$(pgrep -P "$p") || [ "$?" = 1 ] || return 1
  for child in $children; do collect_tree "$child" || return 1; done
  pids+=("$p")
}

# All roots share one grace period. Keep the directory if a process still has it open.
stop_tree() {
  local root p tick st seen=" "
  local -a pids=() alive=()
  for root in "$@"; do collect_tree "$root" || return 1; done
  [ "${#pids[@]}" -gt 0 ] || return 0
  kill -TERM "${pids[@]}" 2>/dev/null || true
  for ((tick = 0; tick <= 25; tick++)); do
    alive=()
    for p in "${pids[@]}"; do
      # A zombie can still answer kill -0, but it can no longer write to TMPDIR.
      st=$(ps -o stat= -p "$p" 2>/dev/null) || st=""
      case ${st//[[:space:]]/} in ""|Z*) ;; *) alive+=("$p") ;; esac
    done
    [ "${#alive[@]}" -gt 0 ] || break
    if [ "$tick" = 20 ]; then
      # A TERM handler may have started more children during the grace period.
      pids=()
      seen=" "
      for p in "${alive[@]}"; do collect_tree "$p" || return 1; done
      kill -KILL "${pids[@]}" 2>/dev/null || true
    else
      pids=("${alive[@]}")
    fi
    if [ "$tick" -lt 25 ]; then sleep 0.1; fi
  done
  for root in "$@"; do
    [[ $root =~ ^[1-9][0-9]*$ ]] || continue
    wait "$root" 2>/dev/null || true
  done
  if [ "${#alive[@]}" -gt 0 ]; then
    echo "Station host processes still present after cancellation: ${alive[*]}. Keeping temporary files." >&2
    return 1
  fi
}
