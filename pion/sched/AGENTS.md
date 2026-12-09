# Working in `pion/sched` (for agents)

Monoid's scheduling core: one pure, deterministic decision (`chat_placement`, `turn_account_route`, `compute_task`)
over a `SchedulingPolicy` v1, the world and a request, with a white-box `DecisionTrace`. `packages/sched_core` is the
single source of truth every consumer (the Node and Pion stations, the client core, Monoid Hub, a Gleam port) calls or
matches; `packages/sched_plugin` runs Monoid's schedule plugins (`pion/plugin_sdk`, on `pion/wasm_vm`) as its
`PluginHooks`; `packages/sched_cli` (`stillfail-sched`) is a thin native CLI over both.

## Rules

- `sched_core` is pure Pion on `pion/rules/packages/form` alone: no IO, clock, random number, global mutable state,
  `extern "C"`, `World`, script VM or Wasm runtime, so it compiles ahead of time for every target (iOS with no JIT
  included). Time is the input's `nowMs`; a weighted split hashes the request key with the input's `seed` (FNV-1a 32).
  Anything a host must plug in goes through `PluginHooks` (`decide_json_with_hooks`), never a new dependency.
- Only `sched_plugin` links `wasm_vm`; `sched_core` never imports it or `plugin_proto`. A schedule plugin is
  refused before it loads unless its manifest names `contributes.sched.protocol` 2 (a module built for protocol 1
  reads a batch as nothing and would refuse everything), every import it makes is allowed for schedule hooks and
  served by this host (`monoid.log` alone: no network, store, secret, clock or random number), and its Wasm hashes to
  the manifest's `sha256`. A manifest may contribute more than schedule hooks; this host serves only those, and the
  imports rule holds all the same. Every host (station, client, web included) runs it on `pion/wasm_vm`, never a
  platform's own Wasm engine, in a 4 MiB sandbox on the protocol's fuel (`plugin_proto`'s `SCHED_MAX_FUEL_PER_CALL`
  a call, `SCHED_MAX_FUEL_PER_DECISION` each plugin's own in a decision, its start charged too; no host setting), and
  float ops answer canonical NaNs: the same input gives the same bytes on every end and CPU, alone or beside other
  plugins.
- Hooks are asked once a batch (a tier's pairs, each target and account said once); a pair is a real
  `(target, account)` or a compute task's or `stationOnly` chat's `(target, none)`, and the account is always the pair's own, never what a
  target's fields say. A target or account is told apart by its place in the world, never its id. One too deep or
  too large to hand over is left out of the request (its pairs get no opinion), never the whole batch. Each decision
  starts every plugin from a clean instance, so no state of a plugin reaches another decision.
- Every plugin failure is fail-open: running out of fuel, a trap, an answer that is not the protocol's shape (a
  non-integer, non-finite or oversized number, the wrong count, a pending or error status) is no opinion (the
  filter keeps, the scorer adds nothing) plus a `HookFault`, and the decision goes on as without it. So a plugin
  filter is a soft constraint: what must hold (data residency, a hard placement rule) goes in the policy's
  constraints, never only in a plugin. A plugin is restarted after any fault and stops being asked for the rest of a
  decision after three faults, once its fuel for the decision is spent or when it cannot be started again; nothing of
  that carries into the next decision. Plugins run in bytewise id order (`str_cmp`, the
  tie-break of every ranking). With no plugin a decision's bytes are `decide_json`'s.
- `vectors/plugin_conformance.json` holds decisions made with plugins: each case runs twice on the same plugins and
  both must be the same bytes (CI runs it on amd64 and arm64 too and compares), and `scripts/plugin_cli_parity.py`
  holds the CLI to it.
  `--update` follows the rules of the core vectors above. The test plugins in `packages/sched_plugin/testdata` are
  written by `gen_plugins.py` there (never edited by hand; `--check` holds them); `sched_vn_affinity.wasm` is the build
  of `pion/plugin_sdk/examples/sched_vn_affinity` whose hash its manifest commits, `legacy_vn_affinity.*` its
  protocol 1 build, kept only to be refused.
- Constraints are the bounded CEL subset of `packages/sched_core/src/expr.pion` (length, node, depth and step bounds; no loops or
  recursion an expression can drive). Never add a construct that can run unbounded, and keep `validate_policy_json`
  refusing what it cannot check statically.
- Output is bytes other languages compare: every score part is rounded to 4 decimals, every list ordered by a fixed
  rule (score, then target id, then profile id, bytewise; a rule with `strictMeteredPriority` puts accounts paid
  for already first and metered ones by `priority` before the score; one with `strictScorerOrder` ranks by each
  scorer's own unrounded key in turn, never the sum, so a default compiled from today's comparators ranks as they do),
  every refusal a stable code. Changing a code, a default
  weight, a field name or an order changes the contract: update `vectors/conformance.json` in the same change.
- `vectors/conformance.json` is the cross-language golden file. Each case keeps readable `assert`s beside its frozen
  `expect`; `stillfail-sched conformance <file> --update` rewrites `expect` from this build (review the diff, never
  update to make a failing assert pass). `packages/sched_core/conformance_vectors_test.pion` is generated from it:
  `stillfail-sched embed-vectors pion/sched/vectors/conformance.json > pion/sched/packages/sched_core/conformance_vectors_test.pion`.
- `project_world_json` is the one projection of stations' rows (the Pion station's directory, Monoid Hub's `describe`
  rows, the client core's) into the world a decision takes; every side calls it or matches `vectors/projection.json`
  byte for byte (`stillfail-sched projection <file> [--update]`, embedded as
  `packages/sched_core/projection_vectors_test.pion` by `embed-vectors`). A fact a station does not say stays
  unsaid (never a 0 turns, sessions or cap, never the station's egress group for an account), a delivery in flight
  is a turn and only `inflightNewSessions` a session, and an account is never made up wider than its own station: a
  missing `accountSummary` gets a host-only `legacy:` account only where the caller allows it, `[]` gets none. Which
  stations' accounts are all given is said (`fullAccountStations`), never guessed from a lent copy's host. A lent copy
  says `borrowedCopy: true` on itself and never runs on its host, whose own word says what it has. An OS or
  architecture is one word whichever a station says (`canon_os`, `canon_arch`: Node's `macos`/`aarch64` are the
  Pion station's `darwin`/`arm64`), in the projection and in `require` alike, so a constraint compares
  `target.os` with `darwin`, `win32` or `linux` and `target.arch` with `x64` or `arm64`. A row's `reservedCpuSlots` and
  `reservedMemGiB` are the caller's own holds the station's word does not count yet, taken from what it says is free;
  never `usage.reservedCpuSlots`, the slots a station promised its own queue (`QUEUE_HEAD`). `usage.queuedTasks` is
  the tasks waiting there for CPU slots.
- An `accountSummary` carries no profile id, so `accountPolicies` cannot reach its buckets here: the station folds
  the workspace's policy into each account (`apply_account_policy`) before it sums them, and the projection marks its
  buckets and `legacy:` accounts `summary: true`, which a decision never matches against `accountPolicies`.
- An account feeds a spillover reason only where it may run at all (`scope_blocker`: runtime, borrowed copy, NoBorrow,
  host gone, share scope, egress group): its refusals elsewhere are said in the trace (`note`), never counted. One
  that lends itself nowhere (no share scope) is judged only in a branch where its host is a live target and paired
  with that host alone, so pairing stays linear in the stations; a route moves a current account that may no longer
  run on its station for that, before its health.
- An account that lists no `models` runs any model but its `disabledModels`: a request for one of them, or for a
  context variant of one (`x[1m]` of `x`), is refused for its model (`MODEL_UNSUPPORTED`), before its sessions are
  read, so a full account never spills such a chat as capacity. A listed `x` never serves `x[1m]`. Names compare
  exactly as given; only this context rule follows the station's driver (`station_drivers`
  `profile_model_disabled_for`, `profile_serves_model`), not its `model_key` folding or Antigravity and Devin variants.
  The projection says a bucket's `disabledModels` in bytewise order, each once, and leaves out an empty list.
- Selectors fail closed and run as validation reads them: a share selector that names no label, expression or egress
  group, has a key validation does not know, an unknown operator or a value not a string selects no station.
- Monoid Hub (`AFK-surf/Cue` `monoid-hub`) is frozen at the core subset: `chat_placement` over `project_world_json`.
  It runs no schedule plugin, external signal or `shadow` observation; what a workspace's `fairShare` or plugins
  change is judged by its stations, never silently by the Hub.
- A policy record's canonical bytes, SHA-256, size bound and which of two stands are
  `packages/sched_core/src/policy_wire.pion`'s alone: stations, the client core and the Hub call or match it, never a
  copy of their own.
- Test data uses made-up people, stations and accounts (`lin@example.com`, `edge-east-1`, `prover-acct`), never real ones.
- No package calls `debug_assert`, which `pionc test --release` leaves out: tests check with `sched_must` (a `panic`).
- Use the pionc of `pion/app/TOOLCHAIN` (what `pion-ui.yml` runs); an older pionc may refuse `test --release`.

## Verify

- `pionc fmt --check pion/sched`
- `pionc check --json pion/sched`
- `pionc test --release --jobs 4 --json pion/sched`
- `pionc build --release --jobs 4 -p sched_cli -o /tmp/stillfail-sched pion/sched`, then
  `/tmp/stillfail-sched conformance pion/sched/vectors/conformance.json` and
  `/tmp/stillfail-sched embed-vectors pion/sched/vectors/conformance.json --check pion/sched/packages/sched_core/conformance_vectors_test.pion`,
  `/tmp/stillfail-sched projection pion/sched/vectors/projection.json`,
  `/tmp/stillfail-sched embed-vectors pion/sched/vectors/projection.json --check pion/sched/packages/sched_core/projection_vectors_test.pion`,
  `/tmp/stillfail-sched plugin-conformance pion/sched/vectors/plugin_conformance.json`,
  `python3 pion/sched/scripts/plugin_cli_parity.py /tmp/stillfail-sched`,
  `python3 pion/sched/packages/sched_cli/replay_cli_test.py /tmp/stillfail-sched` and
  `python3 pion/sched/packages/sched_plugin/testdata/gen_plugins.py --check`
- `ZIG=<zig 0.16> QEMU=<qemu-aarch64> bash pion/sched/scripts/arm64-parity.sh <dir> /tmp/stillfail-sched` (the arm64 leg
  of `pion-ui.yml`'s `pion-client-core-test`)
