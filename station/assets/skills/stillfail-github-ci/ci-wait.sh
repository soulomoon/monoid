#!/bin/bash
# Waits for a pull request's checks: exit 0 when all passed, 1 at the first failure (printing the check and its link),
# 3 when the PR got a new commit, 4 when a PR from a fork has no run yet (it needs approval), 2 when GitHub cannot be read
# (at the first look, or at CI_WAIT_UNREAD looks in a row, 20 by default: 10 minutes at CI_WAIT_EVERY's 30 s).
# Usage: bash ci-wait.sh <PR number> [owner/name, default the current directory's GitHub repository]
# Run it in the background; when it ends, look at the checks yourself before merging.
#
# - Each look is one GraphQL query (a point of GraphQL's own 5000 an hour): the REST calls it made before (gh pr view,
#   gh pr checks' pages, gh run list), every 30 s from every session on a machine sharing one token, spent REST's 5000
#   an hour in twenty minutes for every tool of theirs. Where GraphQL fails, or a commit has more check runs or suites
#   than one query reads, that look is made as before by REST.
# - Checks are judged by the buckets of `gh pr checks` (pass/fail/pending/skipping/cancel), not by grepping text (a
#   repository or link with "fail" in it matches every line).
# - Done means this commit's workflow runs appeared and all completed. Runs of one push are created together: one that
#   has not appeared was not triggered, so no names are waited for.
# - The first failure exits at once, without waiting for the rest, with what the failed check said of it (its failure
#   annotations: scripts/check.sh puts the failing tests there). A running job is now and then reported failed and then
#   in progress again: look at that job before concluding.
# - GitHub's limits are not "GitHub cannot be read": an answer that says the quota is spent (GraphQL's RATE_LIMIT error,
#   none of it left, Retry-After, a secondary limit) sends no look to REST instead and counts toward no CI_WAIT_UNREAD.
#   The script says once until when (UTC) and waits for it. The same where REST's own quota is spent.
# - Each GraphQL look reads the quota left (`rateLimit`, in the same query: `gh api rate_limit`'s graphql figure has
#   said 4798 left where GraphQL itself said 0) and looks less often as it falls: see pace.
set -u
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo 'usage: ci-wait.sh <PR number> [owner/name]' >&2
  exit 2
fi
pr=${1-}
repo=
# Both are checked before GitHub is asked anything (see run-wait.sh): a number caught from a failed `gh api` is its error.
valid_repo() {
  [[ "$1" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || return 1
  case "${1%%/*}" in . | ..) return 1 ;; esac
  case "${1#*/}" in . | ..) return 1 ;; esac
}
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "not a PR number: ${pr:0:40}" >&2; exit 2; }
if [ "$#" -eq 2 ]; then
  repo=${2-}
  valid_repo "$repo" || { echo "not owner/name: ${repo:0:40}" >&2; exit 2; }
fi
every=${CI_WAIT_EVERY:-30}
# (the interval in whole seconds, rounded up and at least 1, for arithmetic; sleep takes it as given, 1.5 too)
secs=${every%%.*}
case "$secs" in '' | *[!0-9]*) secs=0 ;; esac
secs=$((10#$secs))
case "$every" in *.*[1-9]*) secs=$((secs + 1)) ;; esac
[ "$secs" -ge 1 ] || secs=1
most=${CI_WAIT_UNREAD:-20}
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ci-wait.XXXXXX") || exit 2
trap 'rm -rf "$tmp"' EXIT
trap 'exit 143' TERM

# ---- GitHub's quota (the same in run-wait.sh) ----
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

# The repository: the current directory's, else gh's; a limit gh met is waited out, any other failure is 2 as before.
if [ -z "$repo" ]; then
  repo=$(git remote get-url origin 2>/dev/null | sed -nE 's#.*github\.com[:/]([^/]+/[^/]+)$#\1#p' | sed 's/\.git$//')
  while [ -z "$repo" ]; do
    repo=$(gh repo view --json nameWithOwner -q .nameWithOwner 2> "$tmp/rest.err") && break
    w=$(rest_limited) || { cat "$tmp/rest.err" >&2; exit 2; }
    wait_out $w
  done
  waiting=
fi

# A look, as one JSON: {sha, cross, more, checks: [{name, bucket, link, id}], runs: [{name, status, conclusion, url}]},
# status and conclusion as REST says them (lower case).
query='query($owner: String!, $name: String!, $pr: Int!) { rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { isCrossRepository headRefOid
    commits(last: 1) { nodes { commit { oid
      status { contexts { context state targetUrl } }
      checkSuites(first: 30) { pageInfo { hasNextPage } nodes { status conclusion
        workflowRun { databaseId url workflow { name } }
        checkRuns(first: 100, filterBy: { checkType: LATEST }) { pageInfo { hasNextPage }
          nodes { id name status conclusion detailsUrl } } } } } } } } } }'
# (an answer with errors is not taken whole, whatever data it has: a suite it left out is no run that passed)
shape='select((.errors // []) == []) | .data.repository.pullRequest as $p | ($p.commits.nodes[0].commit) as $c | {
  sha: $p.headRefOid, cross: $p.isCrossRepository,
  more: ($c.checkSuites.pageInfo.hasNextPage or ([$c.checkSuites.nodes[].checkRuns.pageInfo.hasNextPage] | any)),
  checks: ([$c.checkSuites.nodes[].checkRuns.nodes[] | {name, link: .detailsUrl, id, bucket: (
      if .status != "COMPLETED" then "pending"
      elif .conclusion == null then null
      elif .conclusion == "SUCCESS" then "pass"
      elif .conclusion == "SKIPPED" or .conclusion == "NEUTRAL" then "skipping"
      elif .conclusion == "CANCELLED" then "cancel"
      else "fail" end)}]
    + [($c.status.contexts // [])[] | {name: .context, link: .targetUrl, id: null, bucket: (
      if .state == "PENDING" or .state == "EXPECTED" then "pending"
      elif .state == "SUCCESS" then "pass"
      else "fail" end)}]),
  runs: [$c.checkSuites.nodes[] | select(.workflowRun != null) | {name: .workflowRun.workflow.name,
    status: (.status | ascii_downcase), conclusion: ((.conclusion // "") | ascii_downcase), url: .workflowRun.url}]}'
by_graphql() {
  ask -f query="$query" -f owner="${repo%%/*}" -f name="${repo#*/}" -F pr="$pr" > "$tmp/body"
  jq -r '.data.rateLimit | select(. != null) | "\(.remaining) \(.resetAt | fromdate)"' "$tmp/body" > "$tmp/rate" 2>/dev/null ||
    rm -f "$tmp/rate"
  [ -s "$tmp/rate" ] || rm -f "$tmp/rate"
  jq -ce "$shape" "$tmp/body" 2>/dev/null
}
# (each call as it answered: a call that failed is no empty list nor a PR from no fork, only gh pr checks' status is
# not read, being 8 with a check pending and 1 with one failed, its JSON said all the same)
by_rest() {
  local sha cross c runs
  sha=$(gh pr view "$pr" -R "$repo" --json headRefOid -q .headRefOid 2>>"$tmp/rest.err") && [ -n "$sha" ] || return 1
  cross=$(gh pr view "$pr" -R "$repo" --json isCrossRepository -q .isCrossRepository 2>>"$tmp/rest.err") || return 1
  case "$cross" in true|false) ;; *) return 1 ;; esac
  c=$(gh pr checks "$pr" -R "$repo" --json name,bucket,link 2>>"$tmp/rest.err")
  # (it says nothing, exiting 1, both where the commit has no check yet and where it could not read them: the
  # commit's check runs and statuses, counted, say which; only on this way, once a look at most)
  if [ -z "$c" ]; then
    # (a limit it met says nothing too: no more calls, the look met a limit)
    ! grep -Eqi 'rate limit|HTTP 429|too many requests' "$tmp/rest.err" 2>/dev/null || return 1
    [ "$(gh api "repos/$repo/commits/$sha/check-runs?per_page=1" --jq .total_count 2>>"$tmp/rest.err")/$(
      gh api "repos/$repo/commits/$sha/status?per_page=1" --jq .total_count 2>>"$tmp/rest.err")" = 0/0 ] || return 1
    c='[]'
  fi
  runs=$(gh run list -R "$repo" --commit "$sha" --limit 50 --json name,status,conclusion,url 2>>"$tmp/rest.err") || return 1
  jq -cn --arg sha "$sha" --argjson cross "$cross" --argjson c "$c" --argjson runs "$runs" \
    'select(($c | type) == "array") | {sha: $sha, cross: $cross, more: false, checks: [$c[] | . + {id: null}], runs: $runs}'
}
# A look read whole: exactly one JSON object with its commit, the checks and the runs as lists of objects, each check
# with its bucket and each run with its status (and its conclusion once completed); else nothing, and a failed look.
# Nothing else is judged: a gh that said nothing, no JSON, two documents or a partial answer (a REST call failing in a
# look) read as "a check failed" before.
whole='select(length == 1) | .[0] | select(type == "object" and (.sha | type) == "string" and .sha != ""
  and (.cross | type) == "boolean" and (.more | type) == "boolean"
  and (.checks | type) == "array" and all(.checks[]; type == "object" and (.bucket | type) == "string")
  and (.runs | type) == "array" and all(.runs[]; type == "object" and (.status | type) == "string"
    and (.status != "completed" or ((.conclusion | type) == "string" and .conclusion != ""))))'
# One look: 0 with the look on stdout, 3 where a limit was reached ($tmp/wake: when to ask again, and which quota),
# else 1. A limit GraphQL's answer says (whatever part of a look came with it) sends no look to REST.
look() {
  local l w
  rm -f "$tmp/rate" "$tmp/wake" "$tmp/rest.err"
  if l=$(by_graphql | jq -sce "$whole" 2>/dev/null) && [ "$(jq -r .more <<< "$l")" = false ]; then
    printf '%s\n' "$l"
    return 0
  fi
  if w=$(limited "$(cat "$tmp/body" 2>/dev/null)"); then
    echo "$w GraphQL" > "$tmp/wake"
    return 3
  fi
  l=$(by_rest 2>>"$tmp/rest.err" | jq -sce "$whole" 2>/dev/null) && { printf '%s\n' "$l"; return 0; }
  if w=$(rest_limited); then
    echo "$w" > "$tmp/wake"
    return 3
  fi
  return 1
}
# A look read into $got: 0; 1 where it could not be read. A limit reached is waited out, said once until when, and is
# no look unread.
read_look() {
  local rc w kind
  while :; do
    got=$(look)
    rc=$?
    [ "$rc" = 3 ] || break
    read -r w kind < "$tmp/wake"
    wait_out "$w" "$kind"
  done
  waiting=
  [ "$rc" = 0 ] && pace
  return "$rc"
}
# What the failed check runs said of their failure (their annotations at level failure), indented under each.
notes() {
  local ids
  ids=$(jq -c '[.[] | select(.id != null) | .id]' <<< "$1")
  [ "$ids" = '[]' ] && return 0
  jq -cn --argjson ids "$ids" '{variables: {ids: $ids}, query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { id annotations(first: 5) { nodes { annotationLevel title message } } } } }"}' |
    gh api graphql --input - 2>/dev/null |
    jq -r '.data.nodes[] | select(. != null) | .id as $id
      | [.annotations.nodes[] | select(.annotationLevel == "FAILURE" and (.message // "") != ""
          and .message != "Process completed with exit code 1.")][:3][]
      | ((if (.title // "") != "" then "\(.title): " else "" end) + .message) as $m
      | "\($id)\t\((if ($m | length) > 600 then $m[:600] + " …" else $m end) | gsub("\n"; "\n      "))"' 2>/dev/null
}

read_look || exit 2
l=$got
read_at=$SECONDS
sha=$(jq -r .sha <<< "$l")
echo "PR #$pr $repo at $sha"

# A PR from a fork has no run at all until the repository approves it: waiting would last until a timeout.
if [ "$(jq -r .cross <<< "$l")" = true ] && [ "$(jq '.runs | length' <<< "$l")" = 0 ]; then
  echo "This PR comes from a fork and its commit has no run yet: approve its runs (gh api -X POST repos/$repo/actions/runs/<id>/approve) or as the project does, then run this again"
  exit 4
fi

while :; do
  now=$(jq -r .sha <<< "$l")
  if [ -n "$now" ] && [ "$now" != "$sha" ]; then
    echo "The PR got a new commit $now (was $sha): run this again"
    exit 3
  fi
  bad=$(jq -c '[.checks[] | select(.bucket == "fail" or .bucket == "cancel")]' <<< "$l")
  if [ "$bad" != '[]' ]; then
    echo "Failed:"
    said=$(notes "$bad")
    # (fields apart by US, not a tab: read joins empty tab-separated fields, and REST's checks have no id)
    jq -r '.[] | "\(.id // "")\u001f\(.name)\u001f\(.link)"' <<< "$bad" | while IFS=$'\x1f' read -r id name link; do
      printf '%s\t%s\n' "$name" "$link"
      [ -n "$id" ] && [ -n "$said" ] && awk -F'\t' -v id="$id" '$1 == id { sub(/^[^\t]*\t/, ""); print "    " $0 }' <<< "$said"
    done
    exit 1
  fi
  # A run dispatched by hand is not always among the PR's checks; completed can still be failed or cancelled.
  bad_runs=$(jq -r '.runs[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped" and .conclusion != "neutral") | "\(.name)\t\(.conclusion)\t\(.url)"' <<< "$l")
  if [ -n "$bad_runs" ]; then
    echo "Runs failed:"
    printf '%s\n' "$bad_runs"
    exit 1
  fi
  if [ "$(jq '(.runs | length) > 0 and ([.runs[] | select(.status != "completed")] | length) == 0 and ([.checks[] | select(.bucket == "pending")] | length) == 0 and (.checks | length) > 0' <<< "$l")" = true ]; then
    echo "All passed: $(jq -r '[.checks[] | .bucket] | group_by(.) | map("\(.[0]) \(length)") | join(", ")' <<< "$l"); runs: $(jq -r '[.runs[].name] | join(" ")' <<< "$l")"
    exit 0
  fi
  # (a look that fails is tried again at the next, as before, but not for ever: a token gone or GitHub down would leave
  # whoever waits on this waiting with no word)
  unread=0
  until sleep "$(gap)"; read_look; do
    unread=$((unread + 1))
    if [ "$unread" -ge "$most" ]; then
      echo "GitHub could not be read for $unread looks in a row ($((SECONDS - read_at)) s since the last one read): see that gh auth status is signed in and the repository is there, then run this again" >&2
      exit 2
    fi
  done
  l=$got
  read_at=$SECONDS
done
