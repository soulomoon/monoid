#!/usr/bin/env bash
# Deepen a normal shallow checkout with commit and tree objects only. Its HEAD blobs are already local, so checkout
# never has to fetch them through Git's unbounded promisor path. Pass --tags when tags (e.g. deployed/beta) are needed.
set -euo pipefail
tags=--no-tags
refs=("HEAD")
for r in "$@"; do
  if [ "$r" = --tags ]; then tags=--tags; continue; fi
  refs+=("+refs/heads/$r:refs/remotes/origin/$r")
done
for i in 1 2 3; do
  shallow=()
  [ ! -f "$(git rev-parse --git-dir)/shallow" ] || shallow=(--unshallow)
  # Bash 3.2 with nounset treats an empty array expansion as unbound.
  if git -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q ${shallow[@]+"${shallow[@]}"} --filter=blob:none "$tags" origin "${refs[@]}"; then
    # A queue base can be outside the history of the current main ref.
    if [[ "${PLAN_RANGE:-}" != *..* ]] || git cat-file -e "${PLAN_RANGE%%..*}^{commit}" 2>/dev/null ||
       git -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=20 fetch -q --no-tags --depth=1 origin "${PLAN_RANGE%%..*}"; then
      exit 0
    fi
  fi
  [ "$i" -lt 3 ] || exit 1
  sleep $((i * 2))
done
