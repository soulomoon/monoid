#!/usr/bin/env bash
# Waits for given workflow runs (a release, a deploy): exit 1 as soon as a job fails, 0 when all succeeded, 2 when a
# run cannot be read at the first look or at RUN_WAIT_UNREAD looks in a row (30 by default: 10 minutes at
# RUN_WAIT_EVERY's 20 s; a later look that cannot read one is made again at the next until then).
# Usage: bash run-wait.sh <owner/name> <run id> [run id ...]
#
# Each run's commit is read once by REST; after that a look at a run is one GraphQL query of its commit's check suites
# (a point of GraphQL's own quota, not REST's 5000 an hour that every session sharing a token spends: ci-wait.sh says
# why). A run its commit's suites do not show, one with more jobs than a query reads, or GraphQL failing is read by
# REST as before (`gh run view`). RUN_WAIT_EVERY: seconds between looks, 20.
#
# As ci-wait.sh: a limit reached is waited out (said once, until when) and is no look unread, and the waiter looks less
# often as GraphQL's quota falls.
set -eu

if [ "$#" -eq 0 ]; then
  echo 'usage: run-wait.sh <owner/name> <run id> [run id ...]' >&2
  exit 2
fi
repo=${1-}
shift
if [ "$#" -eq 0 ]; then
  echo 'at least one run id is needed' >&2
  exit 2
fi
# Every argument is checked before GitHub is asked anything: `gh api` that fails writes its error to stdout, so
# `ids=$(gh api …)` with the quota spent handed each word of the error here as a run id, and each was read by REST at
# every look (from a spent quota, keeping it spent).
valid_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  case "${1%%/*}" in . | ..) return 1 ;; esac
  case "${1#*/}" in . | ..) return 1 ;; esac
}
valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
for id in "$@"; do
  [[ "$id" =~ ^[0-9]+$ ]] || { echo "not a run id: ${id:0:40}" >&2; exit 2; }
done
every=${RUN_WAIT_EVERY:-20}
# (the interval in whole seconds, rounded up and at least 1, for arithmetic; sleep takes it as given, 1.5 too)
secs=${every%%.*}
case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
secs=$((10#$secs))
case "$every" in *.*[1-9]*) secs=$((secs + 1)) ;; esac
[ "$secs" -ge 1 ] || secs=1
most=${RUN_WAIT_UNREAD:-30}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/run-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

# ---- GitHub's quota (the same in ci-wait.sh) ----
now() { date +%s; }
utc() { jq -rn --argjson t "$1" '$t | todate'; }
# A GraphQL query with its answer's headers: the body on stdout, the status line and headers in $tmp/head.
ask() {
  local raw
  raw=$(gh api graphql -i "$@" 2>/dev/null | tr -d '\r')
  case "$raw" in
    HTTP/*$'\n\n'*) printf '%s\n' "${raw%%$'\n\n'*}" > "$tmp/head"; printf '%s' "${raw#*$'\n\n'}" ;;
    HTTP/*) printf '%s\n' "$raw" > "$tmp/head" ;;
    *) : > "$tmp/head"; printf '%s' "$raw" ;;
  esac
}
header() { awk -F': *' -v k="$1" 'NR > 1 && tolower($1) == k { print $2; exit }' "$tmp/head" 2> /dev/null; }
# Whether an answer that did not read says a limit was reached, and if so when to ask again, on stdout: primary (an
# error of type RATE_LIMIT, or no quota left in its headers) at the quota's reset; secondary (Retry-After, status 429 or
# its message) after Retry-After, else a minute (what GitHub asks where it gives none). Never sooner than the interval.
limited() {
  local t code ra left reset rl wake
  t=$(now)
  code=$(awk 'NR == 1 { print $2 }' "$tmp/head" 2> /dev/null)
  ra=$(header retry-after)
  left=$(header x-ratelimit-remaining)
  reset=$(header x-ratelimit-reset)
  jq -se 'any(.[]; any(.errors[]?; .type == "RATE_LIMIT"))' <<< "$1" > /dev/null 2>&1 && rl=1 || rl=
  [ -n "$ra$rl" ] || [ "$code" = 429 ] || [ "$left" = 0 ] || jq -se 'any(.[] | objects; [.message, .errors[]?.message] | any(strings | test("secondary rate limit"; "i")))' <<< "$1" > /dev/null 2>&1 ||
    return 1
  case "$ra" in *[!0-9]*) ra= ;; esac
  case "$reset" in *[!0-9]*) reset= ;; esac
  if [ -n "$ra" ]; then
    wake=$((t + ra))
  elif [ -n "$reset" ] && [ -n "$rl" ] || [ "$left" = 0 ]; then
    wake=${reset:-$((t + 60))}
  else
    wake=$((t + 60))
  fi
  [ "$wake" -gt $((t + secs)) ] || wake=$((t + secs))
  [ "$wake" -gt "$t" ] || wake=$((t + 1))
  echo "$wake"
}
# Where gh's own commands said a limit was reached (their words in $tmp/rest.err: a rate limit, or 429), when to ask
# again and which quota: GraphQL's where they named it (gh repo view, pr view and pr checks ask GraphQL), else REST's.
# The reset is what `gh api rate_limit` (free) says of that quota (REST's only where none of it is left), else a minute.
rest_limited() {
  local t core_left core_reset gq_reset kind wake=
  grep -Eqi 'rate limit|HTTP 429|too many requests' "$tmp/rest.err" 2>/dev/null || return 1
  t=$(now)
  read -r core_left core_reset gq_reset <<< "$(gh api rate_limit \
    --jq '"\(.resources.core.remaining) \(.resources.core.reset) \(.resources.graphql.reset)"' 2>/dev/null)"
  if grep -qi graphql "$tmp/rest.err"; then
    kind=GraphQL
    wake=${gq_reset:-}
  else
    kind=REST
    [ "${core_left:-}" != 0 ] || wake=${core_reset:-}
  fi
  case "$wake" in '' | *[!0-9]*) wake=$((t + 60)) ;; esac
  [ "$wake" -gt $((t + secs)) ] || wake=$((t + secs))
  echo "$wake $kind"
}
# Waits out a limit until $1 (epoch) of quota $2, saying so once until a look reads again (waiting).
waiting=
wait_out() {
  local t
  if [ -z "$waiting" ]; then
    echo "GitHub's $2 quota is spent until $(utc "$1") (UTC): waiting until then (this is not a failure)"
    waiting=1
  fi
  t=$(now)
  sleep $(($1 > t ? $1 - t : 1))
}
# How often to look, by the GraphQL quota the last look found left ($tmp/rate: remaining and reset, epoch): every
# interval while 2500 (half) or more is left, twice it under 2500, four times under 1000, and under 300 not until the
# reset. One look is one point of 5000 an hour that every session of the token shares: a waiter every 30 s spends 120
# an hour, so twenty waiters spend half by themselves, and gh's own commands (pr view, pr create, pr merge) are GraphQL
# too. Slower from half on keeps tens of waiters to about a quarter, then an eighth; the last 300 (some minutes of
# twenty waiters) are kept for those commands. The first line after it slowed says so.
level=0
low_reset=0
pace() {
  local r reset f
  [ -s "$tmp/rate" ] && read -r r reset < "$tmp/rate" || return 0
  case "$r$reset" in '' | *[!0-9]*) return 0 ;; esac
  if [ "$r" -lt 300 ]; then f=3; elif [ "$r" -lt 1000 ]; then f=2; elif [ "$r" -lt 2500 ]; then f=1; else f=0; fi
  low_reset=$reset
  if [ "$f" -gt "$level" ]; then
    level=$f
    if [ "$f" = 3 ]; then
      echo "GitHub's GraphQL quota is low ($r left until $(utc "$reset")): the next look after that"
    else
      echo "GitHub's GraphQL quota is low ($r left until $(utc "$reset")): looking every $(gap) s"
    fi
  fi
  level=$f
}
# Seconds until the next look.
gap() {
  local g
  case "$level" in
    0) echo "$every" ;;
    1) echo $((secs * 2)) ;;
    2) echo $((secs * 4)) ;;
    *) g=$((low_reset - $(now)))
      [ "$g" -gt $((secs * 4)) ] || g=$((secs * 4))
      echo "$g" ;;
  esac
}

# (each run's commit by its place among the arguments: macOS's bash 3.2 has no associative array)
shas=()
for id in "$@"; do
  shas+=("$(gh api "repos/$repo/actions/runs/$id" --jq .head_sha 2>/dev/null ||
    gh run view "$id" -R "$repo" --json headSha -q .headSha 2>/dev/null || true)")
done

query='query($owner: String!, $name: String!, $sha: GitObjectID!) { rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { object(oid: $sha) { ... on Commit {
    checkSuites(first: 30) { nodes { status conclusion workflowRun { databaseId url }
      checkRuns(first: 100, filterBy: { checkType: LATEST }) { pageInfo { hasNextPage }
        nodes { id name status conclusion detailsUrl } } } } } } } }'
# The commit $sha's suites, its GraphQL answer whole: 0; 3 where it said a limit was reached ($tmp/wake); else 1 (the
# run is then read by REST).
suites() {
  local w
  rm -f "$tmp/rate" "$tmp/wake"
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -f sha="$sha" > "$tmp/body"
  jq -r '.data.rateLimit | select(. != null) | "\(.remaining) \(.resetAt | fromdate)"' "$tmp/body" > "$tmp/rate" 2>/dev/null ||
    rm -f "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  jq -sce 'select(length == 1) | .[0] | select((.errors // []) == [] and .data.repository.object != null)' "$tmp/body" 2>/dev/null &&
    return 0
  if w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  return 1
}
# A run as `gh run view --json status,conclusion,jobs` gives it (lower case, jobs with name, status, conclusion, url),
# from its commit's suites; nothing where GraphQL cannot say it whole (3 where it said a limit was reached).
by_graphql() {
  local sha=${shas[$2]:-} b rc=0
  [ -n "$sha" ] || sha=$(gh api "repos/$repo/actions/runs/$1" --jq .head_sha 2>>"$tmp/rest.err") || return 1
  [ -n "$sha" ] || return 1
  b=$(suites) || rc=$?
  [ "$rc" = 0 ] || return "$rc"
  jq -ce --argjson id "$1" '[.data.repository.object.checkSuites.nodes[] | select(.workflowRun.databaseId == $id)]
      | select(length == 1 and (.[0].checkRuns.pageInfo.hasNextPage | not)) | .[0]
      | {status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase),
         jobs: [.checkRuns.nodes[] | {id, name, url: .detailsUrl, status: (.status | ascii_downcase),
           conclusion: ((.conclusion // "") | ascii_downcase)}]}' <<< "$b" 2>/dev/null
}
# A run read whole: exactly one JSON object with its status, its conclusion (null or "" until it completed, said once it
# did) and its jobs as a list of objects, each so too; else nothing, and a failed read. A GraphQL answer with errors is
# none. Nothing else is judged: a gh that said
# nothing, no JSON or two documents read as "a job failed" before.
whole='def said: (.status | type) == "string" and (.conclusion == null or (.conclusion | type) == "string")
    and (.status != "completed" or (.conclusion // "") != "");
  select(length == 1) | .[0] | select(type == "object" and said
    and (.jobs | type) == "array" and all(.jobs[]; type == "object" and said))'
# 0 with the run on stdout; 3 where a limit was reached ($tmp/wake), sending no read to REST for GraphQL's; else 1.
read_run() {
  local g rc=0 w
  rm -f "$tmp/rest.err" "$tmp/rate" "$tmp/wake" "$tmp/body" "$tmp/head"
  g=$(by_graphql "$1" "$2") || rc=$?
  [ "$rc" != 3 ] || return 3
  if [ "$rc" = 0 ] && g=$(jq -sce "$whole" <<< "$g" 2>/dev/null); then
    printf '%s\n' "$g"
    return 0
  fi
  # (an answer that cannot say this run whole, a limit beside it: a limit, not REST's turn)
  if [ -s "$tmp/body" ] && w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  gh run view "$1" -R "$repo" --json status,conclusion,jobs 2>>"$tmp/rest.err" | jq -sce "$whole" 2>/dev/null && return 0
  if w=$(rest_limited); then
    echo "$w" > "$tmp/wake"
    return 3
  fi
  return 1
}
# What the failed jobs said of their failure (their annotations at level failure: scripts/check.sh puts the failing
# tests there), indented under each.
notes() {
  local ids
  ids=$(jq -c '[.[] | .id // empty]' <<< "$1")
  [ "$ids" = '[]' ] && return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { name annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .name as $name
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "  \($name): \((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null || true
}

# (each run's looks not read in a row, and when it was last read, by its place among the arguments: none for one whose
# first look met a limit, then 0, the script's start)
unread=()
read_at=()
first=1
while :; do
  pending=0
  wake=
  k=0
  for id in "$@"; do
    k=$((k + 1))
    # (a quota found spent this round is asked nothing more before its reset)
    if [ -n "$wake" ]; then
      pending=1
      continue
    fi
    rc=0
    run=$(read_run "$id" $((k - 1))) || rc=$?
    if [ "$rc" = 3 ]; then
      # (a limit reached: no look unread; this round waits until it ends)
      read -r w kind < "$tmp/wake"
      wake=$w
      pending=1
      continue
    fi
    pace
    if [ "$rc" != 0 ]; then
      if [ "$first" = 1 ]; then
        echo "cannot read run $id" >&2
        exit 2
      fi
      unread[k]=$((${unread[k]:-0} + 1))
      if [ "${unread[k]}" -ge "$most" ]; then
        echo "cannot read run $id for ${unread[k]} looks in a row ($((SECONDS - ${read_at[k]:-0})) s since it was last read): see that gh auth status is signed in and the run is there, then run this again" >&2
        exit 2
      fi
      pending=1
      continue
    fi
    unread[k]=0
    read_at[k]=$SECONDS
    failed=$(printf '%s' "$run" | jq -c '[.jobs[] | select(.status == "completed" and (.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled" or .conclusion == "action_required"))]')
    if [ "$failed" != '[]' ]; then
      printf 'run %s failed:\n%s\n' "$id" "$(jq -r '.[] | "\(.name)\t\(.url)"' <<< "$failed")" >&2
      notes "$failed" >&2
      exit 1
    fi
    status=$(printf '%s' "$run" | jq -r .status)
    if [ "$status" = completed ]; then
      conclusion=$(printf '%s' "$run" | jq -r .conclusion)
      if [ "$conclusion" != success ]; then
        printf 'run %s ended: %s\n' "$id" "$conclusion" >&2
        exit 1
      fi
    else
      pending=1
    fi
  done
  if [ "$pending" -eq 0 ]; then
    printf 'all runs succeeded: %s\n' "$*"
    exit 0
  fi
  first=0
  if [ -n "$wake" ]; then
    wait_out "$wake" "$kind"
  else
    waiting=
    sleep "$(gap)"
  fi
done
