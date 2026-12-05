#!/bin/bash
# The release job builds and signs while this run's tests run beside it (mbui-testflight.yml), and uploads only once
# they all passed: waits for every `tests / …` job of this run (pion-ui.yml's, a fixed set of jobs all there from its
# start), failing at the first that did not succeed: over once each is completed, pion-ui-check among them.
set -euo pipefail
fail() { echo "testflight: $*" >&2; exit 1; }
[[ ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]] || fail 'no run to read the tests of'
while :; do
  jobs=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/attempts/${GITHUB_RUN_ATTEMPT:-1}/jobs?per_page=100" \
    -q '[.jobs[] | select(.name | startswith("tests / ")) | {name, status, conclusion}]')
  # (skipped is a pass: a job skipped by its own `if` is not this run's to run (43622360127), and one skipped because a job it needs failed is said by that job)
  bad=$(jq -r '.[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped")
    | "\(.name): \(.conclusion)"' <<< "$jobs")
  [ -z "$bad" ] || fail "tests did not pass: $bad"
  open=$(jq '[.[] | select(.status != "completed")] | length' <<< "$jobs")
  check=$(jq '[.[] | select(.name == "tests / pion-ui-check")] | length' <<< "$jobs")
  if [ "$open" = 0 ] && [ "$check" -gt 0 ]; then
    echo "tests passed: $(jq -r '[.[].name] | join(", ")' <<< "$jobs")"
    exit 0
  fi
  sleep 10
done
