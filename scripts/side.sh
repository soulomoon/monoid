#!/bin/sh
# The side run (docs/development.md, "Tests"): the tests CI does not run because they are not the same every run (real
# time, real processes and sockets, networks made up at random), run every few hours, blocking nothing. Branch PRs
# touching core-ts auth/host/protocol/lock/vault paths, station lock paths, or e2e harnesses also run `rigs` and
# `locks-moved` non-blockingly in `.github/workflows/pipeline.yml` (`check-side-core`, outside `gate`). A failure here
# is for an agent to reproduce as a test CI runs, one that fails the same way every time, and to fix; one it cannot
# reproduce is let be.
#
#   sh scripts/side.sh           every part's
#   sh scripts/side.sh core-ts   one part's
set -u
cd "$(dirname "$0")/.."
parts=${*:-core-ts core-abi station station-pion pion-scale rust locks locks-moved locks-as-moved rigs rigs-as-moved move cloud}
status=0
for part in $parts; do
  echo "· side: $part"
  case $part in
    # The mesh on the real addon and iroh-relay (side/mesh-real.test.ts), and on simulated networks made up at random
    # (side/mesh-explore.test.ts, SIM_EXPLORE of them); a new device approved face to face over two real endpoints
    # (side/lock-pair-iroh.test.ts).
    core-ts) (cd client/core-ts && pnpm side) || status=1 ;;
    # Real browser/WASM mesh, on a machine with Chrome (CHROME_BIN can name it).
    browser-mesh) (cd client/core-ts && pnpm side:browser) || status=1 ;;
    # The station's of real processes and the file system as they take their time (station/side): a lock across
    # processes, logs followed by fs.watch, two endpoints on one station's key at a real iroh-relay, and iOS Simulators.
    # The full Pion station E2E and scale files run separately under `station-pion` and `pion-scale` below so side-mac stays within its budget.
    # Keep the native parts list in sync with `station/package.json` `test:side`.
    station) (
      cd station
      # Non-screen side tests each use isolated temp dirs and ephemeral ports, so run them concurrently
      # to keep `side-mac` well under its 10-minute budget even when iOS Simulator rendering spikes under load;
      # keep `side/screen-*.test.ts` serial because they share `SIM_SHARED_UDID`, `SIM_DUO_UDID`, and the desktop screen.
      node ../scripts/native.ts run mesh runner archive-rs pion-reader iroh-relay mesh-relay -- sh -c '
        rc=0
        set --
        for f in side/*.test.ts; do
          case $f in side/pion-station-*.test.ts|side/pion-scale-gate.test.ts|side/screen-*.test.ts) ;; *) set -- "$@" "$f" ;; esac
        done
        if [ $# -gt 0 ]; then
          node --import ./test/setup-env.mjs --test --test-concurrency="${STILLFAIL_SIDE_STATION_JOBS:-4}" "$@" || rc=1
        fi
        set --
        for f in side/screen-*.test.ts; do
          [ -e "$f" ] && set -- "$@" "$f"
        done
        if [ $# -gt 0 ]; then
          node --import ./test/setup-env.mjs --test --test-concurrency=1 "$@" || rc=1
        fi
        exit $rc
      '
    ) || status=1 ;;
    # The full Pion station's real-machine E2E suite (station/side/pion-station-*.test.ts), using the prebuilt
    # `station-pion` and `pion-reader` binaries via scripts/native.ts instead of resolving/building per test file.
    # Run up to 3 independent files in parallel (each uses its own mkdtempSync dir and ephemeral ports; Node sorts
    # test files alphabetically) so macOS and 4-vCPU Linux stay well under the 5-minute cap.
    station-pion) (
      cd station && node ../scripts/native.ts run mesh runner archive-rs pion-reader launcher station-pion -- \
        node --import ./test/setup-env.mjs --test --test-concurrency="${STILLFAIL_SIDE_PION_JOBS:-3}" side/pion-station-*.test.ts
    ) || status=1 ;;
    # Required on an isolated Linux machine before expanding the Pure Pion rollout.
    pion-steady) (
      [ "$(uname -s)" = Linux ] || exit 1
      (
        d=$(mktemp -d) || exit 1
        trap 'rm -rf -- "$d"' EXIT
        cc -std=c11 -O2 -Wall -Wextra -Werror pion/station-host/host_native/native/snapshot_time_test.c \
          -o "$d/snapshot_time_test" || exit 1
        "$d/snapshot_time_test"
      ) || exit 1
      node scripts/native.ts run mesh runner launcher station-pion -- sh -ec '
        export STILLFAIL_MB_STATION_BIN="${STILLFAIL_STATION_PION:?}"
        node --test --test-concurrency=1 pion/station-host/tests/steady/*.test.ts
      '
    ) || status=1 ;;
    # G4 20k-chunk / 5k-file scale latency gate (Node baseline vs Pion), isolated from parallel E2E workers and
    # iOS Simulators so latency budgets measure real contention rather than sibling jobs, using prebuilt
    # `station-pion`, `pion-reader`, `launcher`, and `runner` binaries via scripts/native.ts.
    pion-scale) (
      cd station && node ../scripts/native.ts run mesh runner archive-rs pion-reader launcher station-pion -- \
        node --import ./test/setup-env.mjs --test --test-concurrency=1 side/pion-scale-gate.test.ts
    ) || status=1 ;;
    # The native parts' tests of real processes' timing (#[ignore = "side: …"]): a handover with no gap on real ports,
    # restarts' backoff, a signal that leaves a grandchild be, and live-binary rescue chaos recovery.
    rust) for crate in launcher runner rescue; do (cd station/native/$crate && cargo test --locked -- --ignored) || status=1; done ;;
    # The Linux screen helper on a private Xvfb display. SCREEN_BIN names a built stillfail-screen-linux binary.
    x11-keys) python3 station/side/x11-key-leases.py || status=1 ;;
    # The locks end to end (client/core-ts/e2e/locks.ts): alice's and bob's devices, each still.fail's core in Node,
    # against a cloud, a relay and two stations of their own on this machine (scripts/e2e-local.sh locks-all), the
    # station and the cloud frozen and started anew between; directories and ports of its own, beside the app's e2e.
    locks) (E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks E2E_STATION=/tmp/side-locks-$(id -u) E2E_PORT=28700 \
      E2E_RELAY=28709 bash scripts/e2e-local.sh locks-all) || status=1 ;;
    # A workspace's chain handed over to its people's own logs and what is done in it after (client/core-ts/e2e/locks-moved.ts:
    # an owner's two apps and web page, an admin, a member, two stations, the cloud frozen; scripts/e2e-local.sh
    # locks-moved-all), a run of its own on ports and directories of its own (28740 is a stray relay's on the CI Mac).
    locks-moved) (E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks-moved E2E_STATION=/tmp/side-moved-$(id -u) E2E_PORT=28760 \
      E2E_RELAY=28769 bash scripts/e2e-local.sh locks-moved-all) || status=1 ;;
    # The locks' rounds again with the workspace moved at A's first ask (E2E_LOCKS_MOVED=1, e2e/locks.ts says what is left
    # out after a move and why): a moved workspace put through what an unmoved one is (the lead, 2026-11-14).
    locks-as-moved) (E2E_LOCKS_MOVED=1 E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks-as-moved E2E_STATION=/tmp/side-asmoved-$(id -u) \
      E2E_PORT=28780 E2E_RELAY=28789 bash scripts/e2e-local.sh locks-all) || status=1 ;;
    # A rig end to end (client/core-ts/e2e/rigs.ts): a machine enrolled as alice's rig beside the test station, asked for by
    # a chat's agent, granted, used, taken back (scripts/e2e-local.sh rigs-all), on ports and directories of its own.
    rigs) (E2E_WORK=${RUNNER_TEMP:-/tmp}/side-rigs E2E_STATION=/tmp/side-rigs-$(id -u) E2E_PORT=28720 \
      E2E_RELAY=28729 bash scripts/e2e-local.sh rigs-all) || status=1 ;;
    # The same with the workspace moved as safe mode comes on (E2E_LOCKS_MOVED=1, rigs.ts), on ports of its own.
    rigs-as-moved) (E2E_LOCKS_MOVED=1 E2E_WORK=${RUNNER_TEMP:-/tmp}/side-rigs-as-moved E2E_STATION=/tmp/side-rigsmoved-$(id -u) E2E_PORT=28800 \
      E2E_RELAY=28809 bash scripts/e2e-local.sh rigs-all) || status=1 ;;
    # A station's things moved to another and back, with faults (client/core-ts/e2e/move.ts): two whole stations and a third
    # on a small volume of its own beside the test station, alice's device, chats with files, a git worktree, a job and
    # a vault item moved and moved back, stations killed and started again mid-move (scripts/e2e-local.sh move-all), on
    # ports and directories of its own.
    move) (E2E_WORK=${RUNNER_TEMP:-/tmp}/side-move E2E_STATION=/tmp/side-move-$(id -u) E2E_PORT=28820 \
      E2E_RELAY=28829 bash scripts/e2e-local.sh move-all) || status=1 ;;
    # The same real-station E2E suites driven through the native Pion client core (`STILLFAIL_CORE=pion`),
    # on dedicated ports (28840..28949) so they never collide with concurrent TS Core runs.
    locks-pion) (STILLFAIL_CORE=pion E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks-pion E2E_STATION=/tmp/side-locks-pion-$(id -u) E2E_PORT=28840 \
      E2E_RELAY=28849 bash scripts/e2e-local.sh locks-all) || status=1 ;;
    locks-moved-pion) (STILLFAIL_CORE=pion E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks-moved-pion E2E_STATION=/tmp/side-moved-pion-$(id -u) E2E_PORT=28860 \
      E2E_RELAY=28869 bash scripts/e2e-local.sh locks-moved-all) || status=1 ;;
    locks-as-moved-pion) (STILLFAIL_CORE=pion E2E_LOCKS_MOVED=1 E2E_WORK=${RUNNER_TEMP:-/tmp}/side-locks-as-moved-pion E2E_STATION=/tmp/side-asmoved-pion-$(id -u) \
      E2E_PORT=28880 E2E_RELAY=28889 bash scripts/e2e-local.sh locks-all) || status=1 ;;
    rigs-pion) (STILLFAIL_CORE=pion E2E_WORK=${RUNNER_TEMP:-/tmp}/side-rigs-pion E2E_STATION=/tmp/side-rigs-pion-$(id -u) E2E_PORT=28900 \
      E2E_RELAY=28909 bash scripts/e2e-local.sh rigs-all) || status=1 ;;
    rigs-as-moved-pion) (STILLFAIL_CORE=pion E2E_LOCKS_MOVED=1 E2E_WORK=${RUNNER_TEMP:-/tmp}/side-rigs-as-moved-pion E2E_STATION=/tmp/side-rigsmoved-pion-$(id -u) \
      E2E_PORT=28920 E2E_RELAY=28929 bash scripts/e2e-local.sh rigs-all) || status=1 ;;
    # The Pion core's C bridge to `core_api.h` (pion/client-core/packages/core_abi/native/core_abi_test.c): its threads,
    # wakes and timers on real time, each held to a bound of milliseconds (a timer fires in under 1000, a stop ends in
    # under 200), so a loaded machine can miss one.
    core-abi) (
      d=$(mktemp -d) || exit 1
      trap 'rm -rf "$d"' EXIT
      n=pion/client-core/packages/core_abi/native &&
        cc -O1 -Wall -Wextra -Werror -I pion/client-core/packages/core_abi/native -I "$n" -o "$d/core_abi_test" "$n/core_abi_test.c" "$n/core_pion.c" -lpthread &&
        "$d/core_abi_test"
    ) || status=1 ;;
    # The Pion core's thread replayed at real size, each step it takes held to CORE_STEP_BUDGET_MS (8 by default): a
    # machine's CPU time, so here and never in CI (pion/client-core/packages/core_runtime/src/runtime_step_replay_test.pion).
    core-steps) (CORE_STEP_BUDGET_MS=${CORE_STEP_BUDGET_MS:-8} "${PIONC:-pionc}" test --release --filter "step replay" \
      pion/client-core/packages/core_runtime) || status=1 ;;
    # A self-hosted cloud on workerd (cloud/side): built, signing people in through an SMTP relay and an OpenID provider of
    # the test's own, over real sockets with a CA of its own.
    cloud) (cd cloud && pnpm side) || status=1 ;;
    *) echo "no side part $part"; status=1 ;;
  esac
done
exit $status
