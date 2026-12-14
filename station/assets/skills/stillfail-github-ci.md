---
name: stillfail-github-ci
description: "Wait for a GitHub pull request's checks or given workflow runs to finish (any repository): after pushing a PR, before merging, while a release or deploy runs. Use its scripts instead of writing a polling loop."
---

# Wait for GitHub CI

The scripts sit beside this file: from your workspace, `.claude/skills/stillfail-github-ci/` or
`.agents/skills/stillfail-github-ci/`. Run them as a background command, so its end brings you back; they need `gh`
signed in (else use the login tool) and `jq`.

- A PR: `bash <this skill>/ci-wait.sh <PR> [owner/name]`. Give the repository when not running inside its clone.
  Exits 1 at the first failed or cancelled check, printing it, its link and what its failure annotations say; 0 once this commit's runs all completed
  with nothing pending, listing them; 3 when the PR got a new commit (run it again); 4 when a PR from a fork has no
  run until it is approved; 2 when GitHub cannot be read at the first look or for about 10 minutes in a row
  (`CI_WAIT_UNREAD` looks; it says so: see `gh auth status`).
- Known runs (a release, a deploy after merging): `bash <this skill>/run-wait.sh <owner/name> <run id> ...`, exits 1
  as soon as a job fails, 0 when every run succeeded, 2 when a run cannot be read at the first look or for about 10
  minutes in a row (`RUN_WAIT_UNREAD` looks).
  Both scripts exit 2 without asking GitHub when a run id or PR number is not digits, or a repository not
  `owner/name`. `gh api` writes the error body to stdout when it fails: check the exit code before using what it
  captured (`ids=$(gh api …) || …`), or the error's words become run ids.
- Each look is one GraphQL query (REST only where GraphQL fails or cannot say it whole): the REST quota a token's
  sessions share is what the other `gh` commands need. Do not poll with `gh pr checks` or `gh run view` yourself.
- Every session of the workspace shares the token's GraphQL quota (5000 points an hour) and REST quota (5000 calls an
  hour). The quota left is what GraphQL's own `rateLimit { remaining resetAt }` field (or the `X-RateLimit-Remaining`
  header of its answer) says. Do not trust the `graphql` figure of `gh api rate_limit`: it said 4798 left while
  GraphQL refused every query with 0 left.
- When a quota is spent, a waiter does not fail and does not ask REST in its place. It says once on stdout
  `GitHub's GraphQL quota is spent until <time> (UTC): waiting until then (this is not a failure)` (or REST's), waits
  until then, and goes on. These looks do not count toward the unread limit, so they never end it with 2. Do not
  start more waiters or your own polling then: that spends what is left.
- As the quota falls, a waiter looks less often: twice the interval under 2500 left, four times under 1000, and under
  300 not until the reset. Its first line after it slowed says so.
- Do not wait for workflows by name: the runs of one push are created together, and one that has not appeared was
  not triggered. A wrong name waits until a timeout.

## Reading checks and merging

- After it ends, look at the checks yourself, then merge as a separate command. Never chain a merge after a check or
  a grep (`gh pr checks | grep -v pass; gh pr merge …` merges with red checks too).
- Judge checks by `gh pr checks <PR> --json name,bucket`, not by grepping `fail` in the text: a repository or link
  with that word in it matches every line.
- `gh run list --commit` needs the full sha: a short one finds nothing, which reads as "not running".
- A running job is now and then reported failed, then in progress again: go by the run's conclusion once it
  completed.
- Merge on GitHub (`gh pr merge <PR> --squash` or as the project does), not by squashing onto `origin/main` locally
  and pushing: that undoes what others merged meanwhile.

## Diagnosing a failure

- Start from the first failing step's log: `gh run view --job <job id> --log-failed`.
- `gh run view --job <id> --log` of an earlier attempt has returned the latest attempt's log. For an exact old job,
  read `gh api repos/<owner>/<name>/actions/jobs/<job id>/logs` and check the attempt and times in it.
- `gh run rerun <run> --job <id>` reruns one job without the artifacts earlier jobs built, so a test job that needs
  them fails; rerun the whole run (`gh run rerun <run>`, or `--failed`) instead.
- On a fork, Actions that stop triggering, with dispatch answering 422 "Actions has been disabled" while the settings
  API says enabled, were usually disabled by GitHub for the fork's usage: someone has to re-enable them on the
  repository's Actions page (the API does not show it).
