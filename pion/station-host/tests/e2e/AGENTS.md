# Station host end-to-end tests

## rows_parity

`rows-parity.test.ts` and `rows-parity-handover.test.ts` give a Node station and a Pion station the same events and
compare what each did (`rows-parity-compare.ts`), held to `rows-parity-baseline.json`.

- A red rows_parity belongs to the pull request that turned it red: one engine changed what it does, so the other
  follows in the same pull request, or the pull request carries a commit that shortens the baseline.
- For existing events/scenarios the baseline only shrinks: never add an entry to turn a test green. The one exception is
  a pull request that adds new events/scenarios to rows_parity itself, which may add entries strictly for those new
  scenarios (each with its reason and tier, reviewed by the cutover owners).
- CI trigger boundary: `station-host-rows-parity` runs inside `.github/workflows/pion-station-main.yml` under its
  `on.push.paths` boundary (`#10484`, which omits `station/src/**` to keep VM pool cost down). PRs touching only
  `station/src/**` do not trigger this job; Node-only drift is caught on the daily schedule or the next run that selects
  `station-host-rows-parity` (`host_engines`).
- Who holds the other engine's old behavior to be the bug takes it to the Pion station's cutover owners, and the pull
  request does not merge until they rule.
- The cutover owners keep the baseline and the comparer. When the Node station is removed, the `station-host-rows-parity`
  CI job goes with `check-station`.
