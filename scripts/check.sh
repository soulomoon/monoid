#!/bin/sh
# The checks for what changed. Two kinds:
#   quick: what a commit or push touches, in seconds (icons, TypeScript); the git hooks (.githooks) run it, on
#          whoever commits or pushes, so merging stays quick.
#   full:  that, the tests, cloud's tests, the core's tests, the web against the real iroh wasm, Rust:
#          minutes. Run before a deploy on what the deploy carries.
#
#   sh scripts/check.sh commit        quick, on what is staged (pre-commit)
#   sh scripts/check.sh push <range>  quick, on what a push carries (pre-push), e.g. origin/main..HEAD
#   sh scripts/check.sh full <range>  full, on what the range changed
#   sh scripts/check.sh all           full, as if every file changed
#
# STILLFAIL_CHECK_PART="<part> …" (ts, core-tests, station, station-tests, core) runs only those parts of it: ts the
# icons, the clients' types and bindings, TypeScript, release notes, the tests run by node (web, scripts, cloud) and
# the base and the client core in MoonBit (libs/base, libs/client-core);
# core-tests the core's own tests (client/core-ts/test), all of them or, with STILLFAIL_CORE_SHARD="<i>/<n>", the i-th
# slice of n; station the station (station/: its typecheck) and its native parts' own
# tests (station/native); station-tests the station's tests (station/test), all of them or, with
# STILLFAIL_STATION_SHARD="<i>/<n>", the i-th slice of n; core client/'s Rust (the core's native shells: iroh for the
# web and the apps' IO). Unset: all of them.
#
# The steps run side by side, each as soon as what it needs is there (a directory's node_modules: `prep`); each one's
# output is kept to itself, and they are reported in the order they are listed here, as each is done, with the seconds
# it took (the end of its output when it failed). A run takes as long as its longest step, not all of them.
#
# STILLFAIL_SKIP_RUST_TESTS=1 leaves out the native parts' Rust tests (station/native's, the mesh transport's, client/'s):
# CI runs those tests separately. STILLFAIL_CHECK_PART=rust runs the Rust tests alone. STILLFAIL_RUST_CRATE names
# one of launcher, runner, mesh, screen, screen-linux, mesh-transport or client for a CI shard.
#
# STILLFAIL_SKIP_CHECKS=1 skips it all (git's --no-verify does too); say why when you do.
set -eu
cd "$(dirname "$0")/.."
[ -n "${STILLFAIL_SKIP_CHECKS:-}" ] && { echo "checks skipped (STILLFAIL_SKIP_CHECKS)"; exit 0; }
export PATH="$HOME/.cargo/bin:$PATH"
# One-off builds: incremental state only fills target/, and sccache (if set as the rustc wrapper) skips
# incremental crates.
export CARGO_INCREMENTAL=0

mode=${1:-commit}
full=0
# A commit that concludes a merge (main merged into a branch) is checked against what is merged in: what the branch has
# that main does not, as CI checks it. Against HEAD it would be all main got meanwhile, none of it this commit's.
against=HEAD
if [ "$mode" = commit ] && git rev-parse -q --verify MERGE_HEAD > /dev/null; then against=MERGE_HEAD; fi
case "$mode" in
  commit) changed=$(git diff --cached --name-only --diff-filter=ACMRD "$against" 2>/dev/null || git diff --cached --name-only --diff-filter=ACMRD) ;;
  push) range=${2:?push needs a range}; changed=$(git diff --name-only "$range") ;;
  full) full=1; range=${2:?full needs a range}; changed=$(git diff --name-only "$range") ;;
  all) full=1; changed=$(git ls-files) ;;
  *) echo "usage: sh scripts/check.sh commit | push <range> | full <range> | all" >&2; exit 2 ;;
esac
[ -n "$changed" ] || exit 0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
touches() { printf '%s\n' "$changed" | grep -qE "$1"; }
# (those of $1 but not of $2)
touches_but() { printf '%s\n' "$changed" | grep -E "$1" | grep -qvE "$2"; }
# The lines this run's change adds to the files given (none for `all`, which checks what is, not what changed). A line
# it only moves (taken out of one of them, put in another as it was: a part moved into web/ui) is not added.
added() {
  case "$mode" in
    commit) git diff --cached -U0 "$against" -- "$@" 2>/dev/null || git diff --cached -U0 -- "$@" ;;
    push|full) git diff -U0 "$range" -- "$@" ;;
    *) ;;
  esac > "$tmp/diff"
  grep -E '^-[^-]' "$tmp/diff" | cut -c2- > "$tmp/taken" || true
  grep -E '^\+[^+]' "$tmp/diff" | cut -c2- | grep -vxF -f "$tmp/taken" | sed 's/^/+/' || true
}
# Whether this run does a part (STILLFAIL_CHECK_PART): any when it says none.
part() { [ -z "${STILLFAIL_CHECK_PART:-}" ] || case " $STILLFAIL_CHECK_PART " in *" $1 "*) true ;; *) false ;; esac; }

failed=""
n=0
light=""
# step <name> [after <prep>…] [heavy] <command…>: started now, in the background, once the preps it names are done. A
# heavy one (compiling: Rust, Android) waits for the light ones listed before it: those run in real time (the core's
# mesh, the station's agents, cloud's workers) and on a machine all of whose cores compile they ran out of time.
step() {
  n=$((n + 1))
  printf '%s\n' "$1" > "$tmp/step.$n.name"
  shift
  waits=""
  while [ "$1" = after ]; do waits="$waits $2"; shift 2; done
  before=""
  if [ "$1" = heavy ]; then before=$light; shift; else light="$light $n"; fi
  (
    set +e
    for k in $before; do until [ -e "$tmp/step.$k.done" ]; do sleep 0.1; done; done
    start=$(date +%s)
    echo "$start" > "$tmp/step.$n.start"
    {
      ok=1
      for w in $waits; do ready "$w" || { echo "preparing $w failed:"; cat "$tmp/prep.$w.log"; ok=0; break; }; done
      [ $ok = 1 ] && "$@"
    } > "$tmp/step.$n.log" 2>&1
    echo "$? $(( $(date +%s) - start ))" > "$tmp/step.$n.part"
    mv "$tmp/step.$n.part" "$tmp/step.$n.done"
  ) &
}
# prep <name> <command…>: something steps wait for (`after <name>`), started now in the background, once.
prep() {
  [ -e "$tmp/prep.$1.log" ] && return 0
  : > "$tmp/prep.$1.log"
  name=$1; shift
  ( set +e; "$@" > "$tmp/prep.$name.log" 2>&1; echo $? > "$tmp/prep.$name.part"; mv "$tmp/prep.$name.part" "$tmp/prep.$name.done" ) &
}
ready() {
  until [ -e "$tmp/prep.$1.done" ]; do sleep 0.1; done
  [ "$(cat "$tmp/prep.$1.done")" = 0 ]
}
# The steps started and not done, with how long each has run (and with `tail`, the end of each one's output so far).
running() {
  now=$(date +%s)
  k=0
  while [ $k -lt $n ]; do
    k=$((k + 1))
    [ -e "$tmp/step.$k.start" ] && [ ! -e "$tmp/step.$k.done" ] || continue
    echo "  … $(cat "$tmp/step.$k.name"): running, $((now - $(cat "$tmp/step.$k.start"))) s"
    [ -z "${1:-}" ] || tail -20 "$tmp/step.$k.log" | sed 's/^/      /'
  done
}
# Stopped (CI's time up, ^C): which steps were still running, and where each had got to, said before it ends (a
# check stopped after 10 minutes said only the last step done, not the one it waited for: 39468530573).
# And the test files still running under it, how long each had run: a step's output says only the tests that ended, and
# the one that hung never does (the station's tests stopped at 5 minutes, feat/outflow-tailcat, 41570711413).
below() { for c in $(pgrep -P "$1" 2>/dev/null); do echo "$c"; below "$c"; done; }
open_tests() {
  for p in $(below $$); do ps -o etime= -o args= -p "$p" 2>/dev/null; done | awk 'gsub(/\.test\.(ts|mts|mjs|js)/, "&") == 1 { for (i = 2; i <= NF; i++) if ($i ~ /\.test\.(ts|mts|mjs|js)$/) print "  ◦ " $1 " " $i }'
  # Each of them asked which of its tests runs, or what it still has open (station/test/setup-env.mjs,
  # client/core-ts/test/setup-env.mjs), and the processes under it: the file alone did not say which test hung
  # (41597210040, test/sandbox.test.ts; the core's had nothing to answer it, 45381066232, test/web-sql-bounds.test.ts).
  hung=""
  # (One file each: the runner above them names them all.)
  for p in $(below $$); do ps -o args= -p "$p" 2>/dev/null | awk 'gsub(/\.test\.(ts|mts|mjs|js)/, "&") != 1 { exit 1 }' && kill -USR2 "$p" 2>/dev/null && hung="$hung $p"; done
  [ -n "$hung" ] || return 0
  # Until each has answered, half a second at most: the runner ends the job about a second after its signal, and a
  # whole second waited here was all of it (42939482348: test/screens.test.ts, hung with every test passed, was named
  # and the job ended before what it had open was said).
  w=0
  while [ $w -lt 5 ]; do
    answered=1
    for p in $hung; do [ -e "$STILLFAIL_TEST_HUNG/$p" ] || answered=0; done
    [ $answered = 0 ] || break
    sleep 0.1
    w=$((w + 1))
  done
  for p in $hung; do
    # (One that wrote nothing did not get to the signal: its thread held in a call, or the process ending. Its state
    # and the CPU it takes say which.)
    [ -e "$STILLFAIL_TEST_HUNG/$p" ] || ps -o pid= -o stat= -o pcpu= -o etime= -p "$p" 2>/dev/null | sed 's/^/    did not answer (pid, state, CPU %, since): /'
    sed 's/^/    /' "$STILLFAIL_TEST_HUNG/$p" 2>/dev/null
    for c in $(below "$p"); do ps -o pid= -o etime= -o args= -p "$c" 2>/dev/null | cut -c1-200 | sed 's/^/      under it: /'; done
  done
}
export STILLFAIL_TEST_HUNG="$tmp/hung"
mkdir -p "$STILLFAIL_TEST_HUNG"
trap 'echo "stopped; still running:"; running tail; open_tests; exit 1' INT TERM
# A failed step said to GitHub Actions too: an `::error` annotation of the lines that say what failed (the check run's
# annotations held only "Process completed with exit code 1.", and with the REST quota spent by every session sharing
# one token, an agent reading the run by GraphQL could not tell which test failed), and a section of the job's summary.
annotate() {
  [ "${GITHUB_ACTIONS:-}" = true ] || return 0
  # (without colours: POSIX sh has no $'\033', awk's escape stands for it)
  awk '{ gsub(/\033\[[0-9;]*[A-Za-z]/, ""); sub(/\r$/, ""); print }' "$tmp/step.$1.log" > "$tmp/step.$1.plain"
  grep -E 'left running after its tests|the program running the sessions ended|\.test\.ts: as it ended: |^✖ |AssertionError|ERR_ASSERTION|Error:|error TS[0-9]+|error\[E[0-9]+\]|FAILED' "$tmp/step.$1.plain" | head -12 > "$tmp/step.$1.key" || true
  [ -s "$tmp/step.$1.key" ] || grep -v '^[[:space:]]*$' "$tmp/step.$1.plain" | tail -10 > "$tmp/step.$1.key" || true
  shard=${STATION_SLICE:-${STILLFAIL_STATION_SHARD:-${STILLFAIL_CORE_SHARD:-}}}
  # (a workflow command is one line: its message's %, CR and LF encoded, its title's colons and commas too)
  err_title=$(printf '%s' "${shard:+$shard }$2 failed (${3} s)" | awk '{ gsub(/%/, "%25"); gsub(/:/, "%3A"); gsub(/,/, "%2C"); printf "%s%s", (NR > 1 ? " " : ""), $0 }')
  err_msg=$(head -c 1500 "$tmp/step.$1.key" | awk '{ gsub(/%/, "%25"); gsub(/\r/, "%0D"); printf "%s%s", (NR > 1 ? "%0A" : ""), $0 }')
  printf '::error title=%s::%s\n' "$err_title" "$err_msg"
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  {
    echo "### ${shard:+$shard }$2 FAILED (${3} s)"
    echo '```'
    cat "$tmp/step.$1.key"
    echo '…'
    grep -v '^[[:space:]]*$' "$tmp/step.$1.plain" | tail -30
    echo '```'
  } >> "$GITHUB_STEP_SUMMARY"
}
# Says each step, in order, as it is done; every minute spent waiting, the ones still running.
report() {
  i=0
  while [ $i -lt $n ]; do
    i=$((i + 1))
    name=$(cat "$tmp/step.$i.name")
    w=0
    until [ -e "$tmp/step.$i.done" ]; do
      sleep 0.1
      w=$((w + 1))
      [ $((w % 600)) != 0 ] || running
    done
    read -r rc took < "$tmp/step.$i.done"
    if [ "$rc" = 0 ]; then
      echo "· $name … ok (${took} s)"
      grep '^\[timing\] ' "$tmp/step.$i.log" | sed 's/^/  /' || true
    else
      echo "· $name … FAILED (${took} s)"
      # (what a test file said of itself as it ended, before its summary: a process it left running, its station
      # ending; a file that failed whole says nothing more in the summary's last lines)
      grep -E "left running after its tests|^  [0-9]+ |the program running the sessions ended|\.test\.ts: as it ended: " "$tmp/step.$i.log" | head -20 | sed 's/^/    /'
      # (what Node's test runner and MoonBit's said failed, wherever it is: a subtest's assertion early in a long log
      # was past the tail's 40 lines below)
      grep -E "^✖ |AssertionError|ERR_ASSERTION|Error:" "$tmp/step.$i.log" | head -30 | sed 's/^/    /'
      tail -40 "$tmp/step.$i.log" | sed 's/^/    /'
      # (what a test file left running as it ended fails that file with nothing of its own in the tail: said here
      # wherever it is in the log; main 345b3c51's station 4/6, hub-routes failed whole and nothing said why)
      grep -A6 ': left running after its tests' "$tmp/step.$i.log" | head -60 | sed 's/^/    /'
      annotate "$i" "$name" "$took"
      failed="$failed $name"
    fi
  done
  wait
}
# What this machine has no toolchain for: fine for the quick check, a failure in the full one.
later() { if [ $full = 1 ]; then failed="$failed $1(no toolchain)"; fi; }
has() { command -v "$1" > /dev/null 2>&1; }
rust_tests() { [ "${STILLFAIL_SKIP_RUST_TESTS:-}" != 1 ]; }
rust_part() { [ "${STILLFAIL_CHECK_PART:-}" = rust ] || part "$1"; }
rust_crate() { [ -z "${STILLFAIL_RUST_CRATE:-}" ] || [ "$STILLFAIL_RUST_CRATE" = "$1" ]; }

# node_modules as the lockfile says: a fresh worktree has none, an old checkout may miss what was added since.
# pnpm links from its store, and does nothing when all is there: quick either way.
deps() { (cd "$1" && pnpm install --frozen-lockfile --prefer-offline); }
# The Rust each step builds goes to a target of its own where CARGO_TARGET_DIR names one for all (CI): steps side by
# side would otherwise wait on its lock, and two workspaces' builds of the vendored crates in one target can mix.
cargo_test() { (cd "$1" && shift && if [ -n "${CARGO_TARGET_DIR:-}" ]; then CARGO_TARGET_DIR="$CARGO_TARGET_DIR/$(printf '%s' "$PWD" | cksum | cut -d' ' -f1)"; fi && cargo test "$@"); }

# Tests remembered by what goes into them: where every input is committed (none changed in the worktree), the key is
# their git trees, this script, the toolchains and the machine's kind, and a step that passed at a key on this machine
# passes there again without running (a run of every part, CI's when .github/ changed, built each Rust crate's tests
# for a minute to run them for a second, and ran every suite again). A step's inputs are all it reads: its own
# directory and what it imports or runs from outside it (the native parts, by their sources: scripts/native.ts).
passed_dir=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-check/passed
inputs_key() {
  [ -z "$(git status --porcelain -- "$@" scripts/check.sh)" ] || return 1
  { git ls-tree HEAD -- "$@" scripts/check.sh; rustc -V; node -v; uname -sm; } 2>/dev/null | cksum | tr ' ' -
}
# remember <key> <command…>: runs it, and marks the key passed when it does.
remember() {
  key=$1; shift
  "$@" || return 1
  [ -n "$key" ] && mkdir -p "$passed_dir" && : > "$passed_dir/$key"
  return 0
}
# remembered <name> <inputs> [after <prep>…] [heavy] <command…>: the step, or that it passed before at these inputs.
remembered() {
  name=$1; inputs=$2; shift 2
  # shellcheck disable=SC2086 # the inputs are paths, split on purpose
  key=$(inputs_key $inputs) && key="$(printf '%s' "$name" | cksum | cut -d' ' -f1)-$key" || key=""
  if [ -n "$key" ] && [ -e "$passed_dir/$key" ]; then
    step "$name (passed before, same inputs)" true
    return
  fi
  opts=""
  while [ "$1" = after ]; do opts="$opts after $2"; shift 2; done
  [ "$1" = heavy ] && { opts="$opts heavy"; shift; }
  # shellcheck disable=SC2086 # the options are words, split on purpose
  step "$name" $opts remember "$key" "$@"
}

# Cloudflare's types for the worker (cloud/worker-configuration.d.ts, not committed), once its dependencies are there:
# `wrangler types` takes seconds, so what it made is kept, by what it is made from, for every worktree on this machine.
after_cloud_types() {
  ready cloud || return 1
  [ -f cloud/worker-configuration.d.ts ] && return 0
  key=$(cat cloud/wrangler.jsonc cloud/pnpm-lock.yaml cloud/.dev.vars 2>/dev/null | cksum | tr ' ' -)
  cache=${XDG_CACHE_HOME:-$HOME/.cache}/stillfail-check/worker-configuration-$key.d.ts
  if [ -f "$cache" ]; then cp "$cache" cloud/worker-configuration.d.ts; return 0; fi
  (cd cloud && pnpm run types) || return 1
  mkdir -p "$(dirname "$cache")" && cp cloud/worker-configuration.d.ts "$cache.$$" && mv "$cache.$$" "$cache"
}

# The web core's iroh comes from its wasm build (web/src/core/iroh-pkg, not committed; the core itself is client/core-ts),
# prebuilt for its source (scripts/native.ts iroh-pkg). A machine that can neither get nor build it checks the web
# against stand-ins for the two modules it imports from there; main's deploy checks the real ones.
wasm_pkg() {
  pkg=web/src/core/iroh-pkg
  if node scripts/native.ts iroh-pkg > /dev/null 2>"$tmp/native.log"; then return 0; fi
  sed 's/^/    /' "$tmp/native.log"
  mkdir -p "$pkg"
  cat > "$pkg/stillfail_iroh_wasm.d.ts" <<'TS'
// A stand-in written by scripts/check.sh where iroh's wasm cannot be built (client/iroh-wasm/build.sh replaces it):
// what web/src/core/worker.ts uses of its exports.
export function bind(options: { secretKey: Uint8Array; relayUrls: string[] }): Promise<unknown>;
export default function init(module_or_path?: any): Promise<unknown>;
TS
  printf 'export declare const BUILT_AT: number;\n' > "$pkg/built.d.ts"
  printf 'export const BUILT_AT = 0;\n' > "$pkg/built.js"
  : > "$pkg/.stand-in"
}

# What the core's code and tests import of the station's own files (client/core-ts reaches into station/ by relative
# paths): a change to one alone typechecks the core and runs its tests. #6720 made station/src/sessions/presets.ts'
# Presets answer promises; test/presets-carried.test.ts, which calls them, ran neither, and main was red at the next
# change to the core (43894522015). scripts/core-station.ts (part ts) holds every such import to these three lists.
core_station='^station/test/(fake-control-plane|hub-fakes|mock-hub)\.ts$|^station/src/(api/(admin|request|oldest|events|routes/(presets|stars|board|vault))|cloud/(state|key|vault-lock)|mesh/(credential|device-builds|serve|leaf|enrollment-door|scope-sync|hub-client|hub-stream-bridge|hub-compress)|ops/fibers|sessions/(presets|board-drafts)|vault/(crypto|store))\.ts$|^shared/(lock|moved-from|release-keys|rules-runtime|station-busy|tofu-form|hub-stream-(frame|routes|zstd))\.ts$|^station/test/lock-(chains|fork-choice-model|fork-pool|linear|moved-world|oracle|roster-model|roster4-model|world-sim)\.ts$'
# The core's tests read these (core_test_paths: scripts/plan.sh reads it from this line for CI's check-core; one line,
# in single quotes) and are remembered by these (core_test_inputs).
core_test_paths='^station/test/(fake-control-plane|hub-fakes|mock-hub)\.ts$|^client/core-ts/|^pion/app/packages/settings/src/usage_real\.pion$|^pion/app/packages/sfrealsize/src/|^client/i18n/|^web/src/core/|^web/public/avatars/|^station/native/mesh/|^station/src/(api/(admin|request|oldest|events|routes/(presets|stars|board|vault))|cloud/(state|key|vault-lock)|mesh/(credential|device-builds|serve|leaf|enrollment-door|scope-sync|hub-client|hub-stream-bridge|hub-compress)|ops/fibers|sessions/(presets|board-drafts)|vault/(crypto|store))\.ts$|^vendor/|^rules/js/|^pion/rules/js/|^shared/(lock|moved-from|release-keys|rules-runtime|station-busy|tofu-form|hub-stream-(frame|routes|zstd))\.ts$|^station/test/lock-(chains|fork-choice-model|fork-pool|linear|moved-world|oracle|roster-model|roster4-model|world-sim)\.ts$|^pion/station-main/|^pion/station-test-harness/(build\.sh$|pion\.(toml|lock)$|packages/station_core_harness/)|^pion/station/(TOOLCHAIN$|scripts/ensure-pionc\.sh$|packages/)|^pion/rules/packages/|^pion/base/packages/base_codec/|^scripts/native\.ts$|^scripts/core-slice\.sh$'
core_test_inputs="client/core-ts pion/app/packages/settings/src/usage_real.pion pion/app/packages/sfrealsize/src client/i18n web/src/core web/public/avatars station/native/mesh station/src/api/admin.ts station/src/api/request.ts station/src/api/oldest.ts station/src/api/events.ts station/src/api/routes/presets.ts station/src/api/routes/stars.ts station/src/api/routes/board.ts station/src/api/routes/vault.ts station/src/cloud/state.ts station/src/cloud/key.ts station/src/cloud/vault-lock.ts station/src/mesh/credential.ts station/src/mesh/device-builds.ts station/src/mesh/serve.ts station/src/mesh/leaf.ts station/src/mesh/enrollment-door.ts station/src/mesh/scope-sync.ts station/src/mesh/hub-client.ts station/src/mesh/hub-stream-bridge.ts station/src/mesh/hub-compress.ts station/src/ops/fibers.ts station/src/sessions/presets.ts station/src/sessions/board-drafts.ts station/src/vault/crypto.ts station/src/vault/store.ts vendor rules/js pion/rules/js shared/lock.ts shared/rules-runtime.ts shared/moved-from.ts shared/release-keys.ts shared/station-busy.ts shared/tofu-form.ts shared/hub-stream-frame.ts shared/hub-stream-routes.ts shared/hub-stream-zstd.ts station/test/fake-control-plane.ts station/test/hub-fakes.ts station/test/mock-hub.ts station/test/lock-chains.ts station/test/lock-fork-choice-model.ts station/test/lock-fork-pool.ts station/test/lock-linear.ts station/test/lock-moved-world.ts station/test/lock-oracle.ts station/test/lock-roster-model.ts station/test/lock-roster4-model.ts station/test/lock-world-sim.ts pion/station-main pion/station-test-harness/build.sh pion/station-test-harness/pion.toml pion/station-test-harness/pion.lock pion/station-test-harness/packages/station_core_harness pion/station/TOOLCHAIN pion/station/scripts/ensure-pionc.sh pion/station/packages pion/rules/packages pion/base/packages/base_codec scripts/native.ts scripts/core-slice.sh"

tests_ran=0
if part ts; then
  ts_root='^(scripts|test|spike|shared|bin)/.*\.ts$|^(tsconfig\.json|package\.json|pnpm-lock\.yaml)$'
  ts_web='^web/'
  # (the core's own files the web imports and typechecks under its stricter settings: a change there alone, #2395's
  # util.ts import in error.ts, passed its own check and turned main red at the next change to the web, 8cb036d5)
  web_reads='^client/core-ts/src/'
  # (cloud's lock is shared's, through the rules: cloud/src/lock.ts imports shared/lock.ts and shared/log-keep.ts)
  # (and the commands that uninstall: test/install-windows.test.ts holds the installer's processes to Windows', and
  # test/install.test.ts runs Unix' uninstall and move)
  ts_cloud='^cloud/|^shared/(lock|log-keep|rules-runtime)\.ts$|^client/core-ts/src/lock-form\.ts$|^rules/js/|^bin/stillfail(\.ps1)?$'
  ts_core='^client/core-ts/|^web/src/core/delta\.ts$'
  # Core tests also run for Rust-only client changes. A fresh CI checkout needs both
  # their JS dependencies and the real wasm package even when no TS file changed.
  core_tests=0
  if [ $full = 1 ] && touches '^(test|client|web/src/core)/|^package\.json$'; then core_tests=1; fi

  # Start the longest part-ts steps first (before launching ~50 smaller steps or blocking on wasm_pkg) so `tests: cloud`
  # and MoonBit tests do not sit ~40 s late behind CPU saturation on `range=all` check-linux runs.
  if touches "$ts_cloud"; then
    prep cloud deps cloud
    prep cloud-types after_cloud_types
    if [ $full = 1 ]; then
      remembered "tests: cloud" "cloud client/i18n shared/lock.ts shared/log-keep.ts shared/rules-runtime.ts client/core-ts/src/lock-form.ts rules/js bin/stillfail bin/stillfail.ps1" after cloud sh -c 'cd cloud && pnpm test'
    fi
  fi
  if [ $full = 1 ] && touches '^libs/base/'; then
    # The base in MoonBit (libs/base): every package under its src/ (each directory with a moon.pkg) type-checked for
    # native and for js, and every package's tests run on both (wire's; the mesh's, on a shell stood in for it; on js
    # the turning of the page's shell); for a change to it. By package, never the workspace, and writing no interface
    # (--no-mbti): libs/client-core is a member of its workspace, and moon would write its pkg.generated.mbti files too. No Rust shell is
    # linked here: a native test that reaches the shell's C does not link, and says so (libs/base/AGENTS.md). No test
    # opens a link to a peer, and nothing reads what the page's shell's JavaScript does with iroh.
    if has moon; then
      # shellcheck disable=SC2016 # the command's own variable, expanded by its shell
      step "the base in MoonBit: every package checked for native and js, its tests on both" sh -c 'cd libs/base && pkgs=$(find src -name moon.pkg -exec dirname {} \; | sort) && [ -n "$pkgs" ] && moon check --no-mbti --target native $pkgs && moon check --no-mbti --target js $pkgs && moon test --target native $pkgs && moon test --target js $pkgs'
    else later "the base in MoonBit"; fi
  fi
  if [ $full = 1 ] && touches '^libs/client-core/|^libs/base/'; then
    # The client core in MoonBit (libs/client-core): every package checked for native and js, its tests on both (on a
    # database stood in, no SQLite linked), for a change to it or to the base it stands on. By package, writing no
    # interface, as the base's.
    if has moon; then
      # shellcheck disable=SC2016 # the command's own variable, expanded by its shell
      step "the client core in MoonBit: every package checked for native and js, its tests on both" sh -c 'cd libs/client-core && pkgs=$(find src -name moon.pkg -exec dirname {} \; | sort) && [ -n "$pkgs" ] && moon check --no-mbti --target native $pkgs && moon check --no-mbti --target js $pkgs && moon test --target native $pkgs && moon test --target js $pkgs'
    else later "the client core in MoonBit"; fi
  fi
  if touches "$ts_root" || touches "$ts_web" || touches "$web_reads" || touches "$ts_cloud" || [ $core_tests = 1 ]; then prep root deps .; fi
  if touches "$ts_root" || [ $core_tests = 1 ]; then prep core deps client/core-ts; fi
  if touches "$ts_root" || touches "$ts_web" || touches "$web_reads" || [ $core_tests = 1 ]; then wasm_pkg; fi
  if [ $full = 1 ] && [ $core_tests = 1 ]; then
    # The tests drive the web core itself (test/core-client.test.ts): only with a real build of it.
    if [ -f web/src/core/iroh-pkg/.stand-in ] || [ ! -f web/src/core/iroh-pkg/built.js ]; then later "tests (need the iroh wasm)"; else
      tests_ran=1
      step "tests" after root after core pnpm test
    fi
  fi

  # The clients' types and the UIs' operation bindings are made from the core's (client/core-ts/src/shapes/schema.ts,
  # src/ops.ts): checked in, and never other than what those make.
  if touches '^client/core-ts/(src/shapes/|src/ops\.ts$|scripts/(shapes|operations)\.ts$)|^web/src/core/(shapes|operations)\.ts$'; then
    prep core deps client/core-ts
    step "clients' types" after core node client/core-ts/scripts/shapes.ts --check
    step "operation bindings" after core node client/core-ts/scripts/operations.ts --check
  fi
  # still.fail's colours (web/ui/src/palette.ts), every ink on its grounds held to its contrast floor (scripts/tokens.ts).
  if touches '^web/ui/src/palette\.ts$|^scripts/tokens\.ts$'; then
    step "colours: each ink on its grounds" node scripts/tokens.ts --check
  fi
  # The agents' rules name only what is there (AGENTS.md: These files are kept true): any change may move what one names.
  step "AGENTS.md paths and sizes" node scripts/agents-paths.ts
  # A front is kept across updates: a change to its source closure raises GENERATION in
  # station/native/launcher/src/front.rs, or says it need not, in scripts/front-generation.json (scripts/front-generation.ts).
  # Any change may reach the closure (a package the front comes to depend on), and it reads it in a fraction of a second.
  step "mesh front: a change to its sources raises GENERATION or says it need not" node scripts/front-generation.ts --check
  if [ $tests_ran = 0 ] && touches '^scripts/front-generation\.(ts|json)$|^test/front-generation\.test\.ts$'; then step "mesh front generation guard test" node --test test/front-generation.test.ts; fi
  # What the core imports of the station's is in core_station, core_test_paths and core_test_inputs (above).
  if touches '^client/core-ts/|^scripts/(check\.sh|core-station\.ts)$'; then
    step "core's imports of the station's checked with it" node scripts/core-station.ts "$core_station" "$core_test_paths" "$core_test_inputs"
  fi
  # The features not yet everyone's are one registry, the core's and the app's alike, each read where it decides and
  # none read once gone (client/core-ts/src/features.ts): any change may add or leave a branch on one.
  step "features: one registry, no dead switch or branch left" node scripts/features-check.ts

  # Every file cloud's api, the station and the beta apps' core are built from deploys them (scripts/plan.sh).
  if touches '^(cloud/src/|station/src/|shared/|client/|rules/|pion/tui/|scripts/plan)'; then
    prep station deps station
    step "what is deployed for each file" after station node scripts/plan-covers.ts
  fi
  # Every CI job may take 5 minutes at most (only scripts/ci-timeouts.py's LONGER 10), and says so (timeout-minutes).
  if touches '^\.github/workflows/|^scripts/ci-(timeouts|needs)\.py$'; then
    step "CI jobs: 5 minutes at most" sh -c 'python3 scripts/ci-timeouts.py --self-test && python3 scripts/ci-timeouts.py'
    step "CI jobs: every needs.<job> read is a job named in needs" sh -c 'python3 scripts/ci-needs.py --self-test && python3 scripts/ci-needs.py'
  fi
  # A CI step's limit to the second (its own timeout-minutes is whole minutes).
  if touches '^scripts/with-timeout'; then
    step "a command's limit to the second" bash scripts/with-timeout-test.sh
  fi
  # An artifact a CI job downloads, unzipped whole by its digest or not there at all.
  if touches '^scripts/download-artifact'; then
    step "artifact download: whole by digest or nothing there" bash scripts/download-artifact-test.sh
  fi
  # A rerun passes only after failure before work starts or infrastructure failure (pipeline.yml's gate).
  if touches '^scripts/gate-rerun-check'; then
    step "CI gate: a rerun only before work or after infrastructure failure" node --test scripts/gate-rerun-check.test.mjs
  fi
  # CI timing summary retries transient GitHub API 5xx blips instead of failing runs red.
  if [ $tests_ran = 0 ] && touches '^scripts/ci-time\.ts$|^test/ci-time-retry\.test\.ts$'; then
    step "CI timing: transient GitHub API 5xx retry" node --test test/ci-time-retry.test.ts
  fi
  # The Pion station's closed loop (G3) a merge check where what it runs changed, and pionc's CAS kept job by job.
  if [ $tests_ran = 0 ] && touches '^scripts/(check|plan)\.sh$|^test/g3-gate-plan\.test\.ts$|^\.github/workflows/(pipeline|pion-station-main)\.yml$|^\.github/actions/pion-cas/'; then
    step "CI: G3 in gate, pionc's CAS by job" node --test test/g3-gate-plan.test.ts
  fi
  if touches '^scripts/pion-station-e2e-gate\.mjs$|^test/pion-station-e2e-gate-cleanup\.test\.mjs$'; then
    step "CI: Pion station real-binary E2E gate teardown" node --test test/pion-station-e2e-gate-cleanup.test.mjs
  fi
  # A prebuilt native part's download: asked again after a 5xx or a broken connection, never after a 404.
  if touches '^scripts/native(\.ts|-download-test\.mjs)$'; then
    step "natives: a download asked again after a 5xx" node scripts/native-download-test.mjs
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/native-rustup-lock\.test\.ts$'; then
    step "natives: rustup toolchain and target setup serialized across workers" node --test test/native-rustup-lock.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/native\.ts$|^test/native-cache-retention\.test\.ts$'; then
    step "natives: cache retention keeps each slot's latest copy ahead of superseded versions" node --test test/native-cache-retention.test.ts
  fi
  if touches '^\.github/(actions/setup-mac/upkeep\.sh|test_setup_mac_upkeep\.sh)$'; then
    step "CI: macos-ci disk upkeep removes stale Pion caches and timed-out sft-* dirs" sh .github/test_setup_mac_upkeep.sh
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/(native\.ts|plan\.sh|acquire-shell-station\.sh|acquire-pipeline-natives\.sh|wait-shell\.sh)$|^\.github/workflows/main-natives-linux\.yml$|^test/native-(missing-plan|release-fallback)\.test\.ts$'; then
    step "natives: missing/status via GraphQL, release fallback, and shell-station wait" node --test test/native-missing-plan.test.ts test/native-release-fallback.test.ts
  fi
  # A release's deltas within the job's end, the package and its feed put after them (pion/app/scripts/beta.sh publish).
  if touches '^pion/app/scripts/beta\.sh$|^scripts/beta-deadline'; then
    step "preview publish: deltas bounded by the job's end" bash scripts/beta-deadline-test.sh
  fi
  # Reversible-undo guard (scripts/undone.sh) self-tests when the check or its test suite changes.
  if touches '^scripts/undone(_test)?\.sh$'; then
    step "undone guard self-test" sh scripts/undone_test.sh
  fi
  # Release included-changes manifests, signing verification, and pruning rules.
  if touches '^pion/app/scripts/mac-dmg(-layout\.py|\.sh|-bg\.swift)|^pion/app/scripts/mac_dmg_layout_test\.py$'; then
    step "macOS DMG layout generator" python3 pion/app/scripts/mac_dmg_layout_test.py
  fi
  if touches '^scripts/(release-(included(\.test)?|prune|sign)|tui-release)\.ts$|^shared/release-signed\.ts$|^test/(release-prune|tui-release)\.test\.ts$'; then
    if [ $tests_ran = 1 ]; then
      step "release included-changes manifest test" node --test scripts/release-included.test.ts
    else
      step "release signing and pruning" node --test scripts/release-included.test.ts test/release-prune.test.ts test/tui-release.test.ts
    fi
  fi
  # The app's variants and carried files read with no MoonBit (win.sh variant(), mac-app.sh load_variant, scripts/assets).
  if [ $tests_ran = 0 ] && touches '^pion/app/(mbui\.json|scripts/(win\.sh|mac-app\.sh|assets))$|^test/app-nomoon-fallbacks\.test\.ts$'; then
    step "the app's variants and carried files with no MoonBit" node --test test/app-nomoon-fallbacks.test.ts
  fi
  # The UIs never make a request of a station or still.fail cloud themselves: they name what they want done
  # (client/core-ts/src/ops.ts), and the core, which knows what it changes, brings every topic that shows it up to date.
  if touches '^(web/src|web/ui|pion/app/packages|pion/ui/packages)/'; then
    step "no requests from the UIs" sh -c '! git grep -nE "(station|cloud)\.request\(" -- web/src web/ui pion/app/packages pion/ui/packages'
  fi
  # The design system (web/ui, @stillfail/ui) stands on its own: nothing of the app's (web/src: its core, station,
  # cloud, preferences), so the share page and anything else can draw with it. The app gives it what it needs (words,
  # language, shortcut keys) through its setters.
  if touches '^web/ui/'; then
    step "the design system on its own" sh -c '! git grep -nE "(from|import) +\"(\.\./)+(src|client|station|cloud)/|@stillfail/core-ts" -- web/ui'
  fi
  # Colours mixed in sRGB: Chromium leaves an OKLCH mix of near greys with its hue unset but a little chroma, and draws
  # it at hue 0, so the grey grounds (code, tables, tool steps) turned pink.
  if touches '^(web/src|web/ui)/'; then
    step "colours mixed in sRGB" sh -c '! git grep -n "in oklch" -- web/src web/ui'
  fi
  # Prefixes are the build's (Lightning CSS adds -webkit- where the browsers built for want it). Written by hand after
  # the standard property, Lightning CSS keeps only the last of the two, the prefixed one: Chrome drew no frosted glass
  # behind the site's bar, the composer or the viewers, and selected text the styles said not to.
  if touches '^(web/src|web/ui)/'; then
    step "prefixes from the build" sh -c '! git grep -nE "Webkit(BackdropFilter|UserSelect|Mask[A-Za-z]*|BoxDecorationBreak):" -- web/src web/ui'
  fi
  # Type sizes are the tokens' (web/ui/src/styles/tokens.css.ts: text-micro … text-display), never a style's own (an em, relative to its text, may be).
  if touches '^web/(src|ui)/'; then
    step "type sizes from tokens" sh -c '! git grep -nE "fontSize: *(\"[0-9.]+(px|rem)|[0-9])|font: *\"[^\"]*[0-9.]+px" -- "web/src/*.css.ts" "web/ui/*.css.ts"'
    # Three weights: 400, 500 to stand out, 600 for titles (the official site's hero aside).
    step "three type weights" sh -c '! git grep -nE "fontWeight: *\"?(100|200|300|[5-6][1-9]0|[5-6][0-9][1-9]|7[0-9]{2}|8[0-9]{2}|9[0-9]{2}|bold|bolder|lighter)\b" -- "web/src/*.css.ts" "web/ui/*.css.ts" ":!web/src/site/"'
    # The safe area is read through --safe-top … (styles/global.css.ts), never env() itself: the stories put the page on
    # each phone's by setting those.
    step "safe area through its vars" sh -c '! git grep -n "env(safe-area-inset" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx" ":!web/src/styles/global.css.ts"'
    # Motion reduced is read from the page's root (@stillfail/ui styles/still.ts STILL, motion.ts reducedMotion), which
    # the 外观 page's setting decides when it says so; a media query of its own would not hear the setting. The official
    # site's own motion, before its script runs, goes by the query.
    step "reduced motion from the root" sh -c '! git grep -n "prefers-reduced-motion" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx" ":!web/ui/src/motion.ts" ":!web/ui/src/styles/still.ts" ":!web/src/site/"'
    # Motion reduced is one clock, not a way of its own (motion.ts reducedMotion): a script plays through it (Motion's
    # animate, play, motionMs, glideShare) and does what it does as ever, its motion only taking no time. What loops
    # (motion.ts restingLoop), the phone's bar on its own springs and the official site's pointer play are all that ask.
    step "reduced motion as one clock" sh -c '! git grep -nE "reducedMotion\(\)|\.animate\(" -- "web/src/*.ts" "web/src/*.tsx" "web/ui/*.ts" "web/ui/*.tsx" ":!web/ui/src/motion.ts" ":!web/src/mobile/Bar.tsx" ":!web/src/site/motion.ts"'
    # No corner of its own in what a change adds: a corner is a token (vars.r*) or follows what it sits in (align.ts
    # surface/inner, docs/ui-panels.md); circles, capsules and marks of 4 or less may say theirs, as may a line that says
    # why with "own corner:".
    added 'web/src/*.css.ts' 'web/ui/*.css.ts' | grep -E '[bB]order[A-Za-z]*Radius: *([`"][^`"]*([5-9]|[1-9][0-9]+)(\.[0-9]+)?px|([5-9]|[1-9][0-9]+)\b)' \
      | grep -vE 'Radius: *("999px"|999\b)|own corner:' > "$tmp/corners" || true
    step "no corner of its own (in what this adds)" sh -c "! grep . '$tmp/corners'"
    # One light for the pointer in what a change adds: a hover lays the ink, `vars.hover` (lit.ts
    # `litOver` over a ground of its own), or takes a solid ground a step towards the page (`vars.primaryHover`, a colour
    # 85% mixed with the canvas); never a colour, a tint or a filter of its own. One that must says why with "own hover:".
    added 'web/src/*.css.ts' 'web/ui/*.css.ts' | grep -E ':hover[^{]*\{[^}]*(background(Color)?|filter): *' \
      | grep -vE '(background(Color)?): *(vars\.hover|vars\.primaryHover|ink|"none"|"transparent")\b|85%, \$\{vars\.canvas\}|own hover:' > "$tmp/hovers" || true
    step "one light for the pointer (in what this adds)" sh -c "! grep . '$tmp/hovers'"
    # No margin taken back by hand: a ground reaching past its words, a corner, a column, a centring is one of
    # styles/align.ts's (bleedX, surface, columns, centred…), so its numbers are said once (a var's own negative may be).
    step "no hand-written negative margins" sh -c '! git grep -nE "margin[A-Za-z]*: *(-[0-9]|[\"\`][^\"\`]*[ (]-[0-9]|[\"\`]-[0-9])" -- "web/src/*.css.ts" "web/ui/*.css.ts" | grep -v "calc(-1 \* var("'
    # A small panel stands on controls.css.ts popover: surface() only for it and the three that are not
    # popovers (a notice, ⌘K, the composer's list of chats).
    step "small panels on one ground" sh -c '! git grep -n "\.\.\.surface(" -- "web/src/*.css.ts" "web/ui/*.css.ts" ":!web/ui/src/styles/controls.css.ts" ":!web/src/SystemBubbles.css.ts" ":!web/src/Switcher.css.ts" ":!web/src/ChatRef.css.ts"'
  fi
  # (Its own condition: inside the web pages' block it ran only when a change touched web/src or web/ui.)
  if touches '^(client/core-ts/src|station/src|cloud/src)/'; then
    # No polling between still.fail's own parts (AGENTS.md): what a change adds to the core, the station or the cloud sets
    # no timer that reads something of another part again; that part tells (an event, a stream). A timer that must be
    # says on its line which it is with "timer:" (a heartbeat, a sample of this machine, a retry after a failure, a
    # timeout or deadline, a debounce, an outside system that tells nothing). (`.every(` with a time: a list's is not one.)
    added 'client/core-ts/src/*.ts' 'station/src/*.ts' 'cloud/src/*.ts' | grep -nE '\.every\(([A-Z0-9]|this\.timing)|setInterval\(|Schedule\.(spaced|fixed|exponential)|Effect\.repeat\(|Effect\.forever\(' \
      | grep -v 'timer:' > "$tmp/timers" || true
    step "no polling between still.fail's parts (in what this adds)" sh -c "! grep . '$tmp/timers'"
  fi
  # The station's main thread waits on nothing (station/AGENTS.md): what a change adds there calls no synchronous file
  # call, process or compression of node's (fs, child_process, zlib) unless its line says why with "sync:". What runs on
  # no other thread may: a worker's own file (`*worker.ts`), the readers' (src/read/, but for what of it the main thread
  # runs: the pool, the builders and their requests, and the transcripts it follows), the command line (src/cli.ts), and
  # the update's (src/updates/command.ts, `stillfail-station update`, and the delta applier it alone runs,
  # src/updates/delta.ts: a process apart, release.ts applyApart; flagged on main 154f6d15, 42758290890, 2026-11-10).
  if touches '^station/src/'; then
    {
      added 'station/src/*.ts' ':(exclude,glob)station/src/**/*worker.ts' ':(exclude)station/src/read' ':(exclude)station/src/cli.ts' \
        ':(exclude)station/src/updates/command.ts'
      added 'station/src/read/pool.ts' 'station/src/read/mb-reader.ts' 'station/src/read/tail.ts' 'station/src/read/transcript.ts' \
        'station/src/read/*-builder.ts' 'station/src/read/*-requests.ts' ':(exclude,glob)station/src/**/*worker.ts'
    } | grep -nE '\b(access|appendFile|chmod|chown|close|copyFile|cp|exists|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|lchown|link|lstat|lutimes|mkdir|mkdtemp|open|opendir|read|readdir|readFile|readlink|readv|realpath|rename|rm|rmdir|stat|statfs|symlink|truncate|unlink|utimes|write|writeFile|writev|exec|execFile|spawn|gzip|gunzip|deflate|deflateRaw|inflate|inflateRaw|unzip|brotliCompress|brotliDecompress|zstdCompress|zstdDecompress)Sync(\.native)?\(' \
      | grep -v 'sync:' > "$tmp/syncs" || true
    step "the station's main thread waits on nothing (in what this adds)" sh -c "! grep . '$tmp/syncs'"
    # A database the process serving writes as the next one starts beside it (a handover): what a change adds opens no
    # SQLite connection without a busy timeout, and begins no transaction but BEGIN IMMEDIATE outside one already open:
    # a deferred BEGIN or a SAVEPOINT begun outside a transaction that reads and then writes is refused the write at once,
    # with no busy timeout waited ("database is locked": a station's next process stopped by itself, 2026-11-14). One that
    # only reads, or one of its own (":memory:", a file no other connection opens), says so on its line with "deferred:".
    added 'station/src/*.ts' | grep -nE 'new DatabaseSync\(' | grep -vE 'timeout|":memory:"|deferred:' > "$tmp/sqlite" || true
    added 'station/src/*.ts' | grep -nE 'exec\(["`](BEGIN( DEFERRED)?["`;]|SAVEPOINT )' | grep -v 'deferred:' >> "$tmp/sqlite" || true
    step "a starting process waits its turn for the database (in what this adds)" sh -c "! grep . '$tmp/sqlite'"
  fi
  # Every part speaks every language its people do: no Chinese string literal in station/src, client/core-ts/src,
  # web/src, pion/client-core/packages or pion/station-main/packages beyond its list
  # (scripts/{station,core,web,pion-core,pion-station}-words.allow), which only falls; a person's words go through the
  # catalog (scripts/i18n-words.ts). The web's .tsx are read by TypeScript's parser, so after the root's packages.
  if touches '^station/src/|^client/core-ts/src/|^web/src/|^pion/client-core/packages/|^pion/station-main/packages/|^scripts/(station|core|web|pion-core|pion-station|i18n)-words\.(ts|allow)$'; then
    case "$mode" in
      commit) words_args="--base $against" ;;
      push|full) words_args="$range" ;;
      all)
        if git rev-parse --verify origin/main >/dev/null 2>&1; then
          words_args="origin/main..HEAD"
        else
          words_args=""
        fi
        ;;
      *) words_args="" ;;
    esac
  fi
  if touches '^station/src/|^scripts/(station|i18n)-words\.ts$|^scripts/station-words\.allow$'; then
    # shellcheck disable=SC2086
    step "station words: no Chinese literal in station/src beyond the list that only falls" node scripts/station-words.ts $words_args
  fi
  if touches '^client/core-ts/src/|^scripts/i18n-words\.ts$|^scripts/core-words\.allow$'; then
    # shellcheck disable=SC2086
    step "core words: no Chinese literal in client/core-ts/src beyond the list that only falls" node scripts/i18n-words.ts --target core $words_args
  fi
  if touches '^web/src/|^scripts/i18n-words\.ts$|^scripts/web-words\.allow$'; then
    prep root deps .
    # shellcheck disable=SC2086
    step "web words: no Chinese literal or JSX text in web/src beyond the list that only falls" after root node scripts/i18n-words.ts --target web $words_args
  fi
  if touches '^pion/client-core/packages/|^scripts/i18n-words\.ts$|^scripts/pion-core-words\.allow$'; then
    # shellcheck disable=SC2086
    step "pion core words: no Chinese literal in pion/client-core/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-core $words_args
  fi
  if touches '^pion/station-main/packages/|^scripts/i18n-words\.ts$|^scripts/pion-station-words\.allow$'; then
    # shellcheck disable=SC2086
    step "pion station words: no Chinese literal in pion/station-main/packages beyond the list that only falls" node scripts/i18n-words.ts --target pion-station $words_args
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/(station|i18n)-words\.ts$|^test/(station|i18n)-words\.test\.ts$'; then
    prep root deps .
    step "words checks' own tests" after root node --test test/station-words.test.ts test/i18n-words.test.ts
  fi
  # No way into a station from outside (AGENTS.md): every socket a station listens on is this machine's own, and says
  # so on its line (127.0.0.1; the fd the launcher holds, a Unix socket's path); the mesh's endpoint is bound by
  # mesh/native.ts. No tunnel in the station or the cloud. (A `.listen(` given a function is an event's, not a socket's.)
  if touches '^(station/src|station/native|cloud/src)/'; then
    step "stations listen on this machine only" sh -c '! git grep -nE "\.listen\((\{|[^()=>]*,)|TcpListener::bind|UdpSocket::bind" -- station/src station/native cloud/src ":!*/tests/*" ":!*.test.*" | grep -vE "127\.0\.0\.1|\bfd\b|\bpath\b"'
    step "no tunnel into a station" sh -c '! git grep -niE "tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale (funnel|serve)" -- station/src station/native cloud/src'
  fi
  # The mesh's base (station/AGENTS.md, Its shape): its wire and door, and what they stand on, serve another program
  # without the station's business, so none of them imports a file outside their own set, a type's either, nor says
  # still.fail's name in its code (scripts/mesh-base.ts lists the set and the leaves it may import).
  if touches '^station/src/|^pion/station-main/packages/mesh_(wire|door|accept)/|^scripts/mesh-base\.ts$'; then
    step "the mesh's base imports nothing of the station's business" node scripts/mesh-base.ts
  fi
  if touches '^pion/station-main/|^pion/station/|^scripts/pion-station-hygiene\.mjs$'; then
    case "$mode" in
      commit) hygiene_base="--base HEAD" ;;
      push|full) hygiene_base="--base ${range%%..*}" ;;
      all)
        if base=$(git merge-base origin/main HEAD 2>/dev/null); then
          hygiene_base="--base $base"
        else
          hygiene_base=""
        fi
        ;;
      *) hygiene_base="" ;;
    esac
    # shellcheck disable=SC2086
    step "pion station: no wave names, no production test hooks" node scripts/pion-station-hygiene.mjs $hygiene_base
  fi
  # The retired MoonBit compat package and transpiler names stay gone from every Pion workspace, not only those whose
  # own workflow runs pion/app/scripts/check-hygiene.sh (a pion/wasm_vm change once brought them back unseen). Git
  # quotes a non-ASCII path (core.quotePath), so the path may start with `"`.
  if touches '^"?pion/'; then
    step "pion: no mbt_compat or mbt2pion names anywhere under pion/" sh pion/app/scripts/check-hygiene.sh --retired
  fi
  if touches '^scripts/pion-station-hygiene\.mjs$|^station/test/pion-station-hygiene\.test\.ts$'; then
    step "pion station hygiene's own test" node --test station/test/pion-station-hygiene.test.ts
  fi
  # The Pion catalogs are generated from client/i18n (scripts/gen-pion-i18n.mjs): the station's every station.json key,
  # the client core's the keys its sources name and every station key (a notice's code), each a `tr` call names being in
  # the catalog.
  if touches '^client/i18n/|^scripts/gen-pion-i18n\.mjs$|^pion/station-main/scripts/gen-i18n\.mjs$|^pion/station-main/packages/station_ops/src/i18n_catalog\.pion$|^pion/client-core/packages/'; then
    step "pion catalogs generated from client/i18n" node scripts/gen-pion-i18n.mjs --check
  fi
  # The Pion chat view's notice cases are generated from the shared edit vectors and the reader page an English station
  # answers, with the TypeScript core's words of them (pion/client-core/scripts/gen-notice-vectors.mjs).
  if touches '^client/i18n/|^client/core-ts/src/|^station/test/fixtures/notice-reader-page\.json$|^pion/client-core/scripts/gen-notice-vectors\.mjs$|^pion/client-core/packages/views/src/notice_vectors_test\.pion$'; then
    step "pion chat view notice cases generated from the shared vectors" node pion/client-core/scripts/gen-notice-vectors.mjs --check
  fi
  # The shapes the Pion client core puts its values through are generated from client/core-ts's schema
  # (pion/client-core/scripts/gen-pion-shapes.mjs).
  if touches '^client/core-ts/src/shapes/|^pion/client-core/scripts/gen-pion-shapes\.mjs$|^pion/client-core/packages/present/src/shapes_gen\.pion$'; then
    step "pion client core shapes generated from client/core-ts's schema" node pion/client-core/scripts/gen-pion-shapes.mjs --check
  fi
  # A mermaid chart's words are measured by the TypeScript core's table of Inter's advances
  # (pion/client-core/scripts/gen-mermaid-widths.mjs).
  if touches '^client/core-ts/src/mermaid-widths\.ts$|^pion/client-core/scripts/gen-mermaid-widths\.mjs$|^pion/client-core/packages/present/src/mermaid_widths_gen\.pion$'; then
    step "pion client core mermaid widths generated from client/core-ts's table" node pion/client-core/scripts/gen-mermaid-widths.mjs --check
  fi
  # A formula's glyphs are the TypeScript core's TeX font, each an outline the UIs hold
  # (pion/client-core/scripts/gen-math-font.mjs).
  if touches '^client/core-ts/src/math-font\.ts$|^pion/ui/packages/sf_assets_data/src/math_glyphs\.pion$|^pion/client-core/scripts/gen-math-font\.mjs$|^pion/client-core/packages/views/src/math_font_gen\.pion$'; then
    step "pion client core math font generated from client/core-ts's table" node pion/client-core/scripts/gen-math-font.mjs --check
  fi
  # The password manager package's parity data is the TypeScript core's answers
  # (pion/client-core/scripts/gen-passwords-parity.mjs, with client/core-ts's packages).
  if touches '^client/core-ts/src/passwords/|^pion/client-core/scripts/gen-passwords-parity\.mjs$|^pion/client-core/packages/passwords/'; then
    prep core deps client/core-ts
    step "pion client core passwords parity data from client/core-ts" after core node pion/client-core/scripts/gen-passwords-parity.mjs --check
  fi
  # A workspace's plugins as the TypeScript core reads and changes them (pion/client-core/scripts/gen-plugins-parity.mjs,
  # with client/core-ts's packages): what the Pion core and pion/plugin_registry are held to.
  if touches '^client/core-ts/src/plugin-registry\.ts$|^client/core-ts/src/plugins-view\.ts$|^client/core-ts/test/plugins-fixture\.ts$|^pion/client-core/scripts/gen-plugins-parity\.mjs$|^pion/client-core/packages/sync/src/plugins_|^pion/plugin_registry/|^pion/plugin_sdk/examples/[^/]*/manifest\.json$'; then
    prep core deps client/core-ts
    step "pion client core plugins parity data from client/core-ts" after core node pion/client-core/scripts/gen-plugins-parity.mjs --check
  fi
  # What may be kept of a topic is the TypeScript core's (pion/client-core/scripts/gen-topic-policy-parity.mjs, with
  # client/core-ts's packages).
  if touches '^client/core-ts/src/topic-policy\.ts$|^client/core-ts/src/auth-gen\.ts$|^client/core-ts/src/protocol\.ts$|^pion/client-core/scripts/gen-topic-policy-parity\.mjs$|^pion/client-core/packages/protocol/src/topic_policy'; then
    prep core deps client/core-ts
    step "pion client core topic policy parity data from client/core-ts" after core node pion/client-core/scripts/gen-topic-policy-parity.mjs --check
  fi
  # And the app's own table (pion/app/packages/sfbase's topic_policy_gen.pion: what the UI keeps and shows kept) is held to
  # the same answers by its parity test (pion/app/scripts/gen-topic-policy-parity.mjs, run by pionc test there).
  if touches '^client/core-ts/src/topic-policy\.ts$|^client/core-ts/src/protocol\.ts$|^pion/app/scripts/gen-topic-policy-parity\.mjs$|^pion/app/packages/sfbase/src/topic_policy_(gen|parity_test)\.pion$'; then
    prep core deps client/core-ts
    step "the app's topic policy parity data from client/core-ts" after core node pion/app/scripts/gen-topic-policy-parity.mjs --check
  fi
  # The core's bytecode and its cache (pion/app/scripts/core.sh hermes, HBC_CACHE) held to what it is made of, on a
  # made-up compiler and bundler.
  if touches '^pion/app/scripts/(core|core-cache-test|env)\.sh$'; then
    step "the core's bytecode cache follows its inputs (core.sh hermes)" bash pion/app/scripts/core-cache-test.sh
  fi
  # The app's words (sfbase's and settings' five tables) are client/i18n/catalog's, and the web's files a page of it
  # carries (viz.css, bridge.js, components.js, design/icons, the preview's page.js) are those files as they are, and
  # the iOS share extension's words (pion/app/ios/share) the catalog's (pion/app/scripts/gen-carried.mjs: written again
  # by it). Each key the app's sources name is in the tables.
  if touches '^client/i18n/catalog/|^web/src/viz/(viz\.css|bridge\.js|components\.js)$|^design/icons/|^pion/app/assets/preview/page\.js$|^pion/(app|ui)/packages/[^/]+/src/[^/]+\.pion$|^pion/app/scripts/gen-carried\.mjs$|^pion/app/ios/share/'; then
    step "the app's words from client/i18n/catalog and the web's files it carries" node pion/app/scripts/gen-carried.mjs --check
  fi
  if [ $tests_ran = 0 ] && touches '^pion/app/scripts/gen-carried\.mjs$|^test/gen-carried\.test\.ts$'; then
    step "the app's words and carried files: what fails and what is written" node --test test/gen-carried.test.ts
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/gen-pion-i18n\.mjs$|^test/gen-pion-i18n\.test\.ts$'; then
    step "pion catalogs' generator's own test" node --test test/gen-pion-i18n.test.ts
  fi
  # A station's coded notices as clients show them (client/i18n/notice-codes.json): station keys every language says.
  if [ $tests_ran = 0 ] && touches '^client/i18n/|^test/notice-codes\.test\.ts$'; then
    step "notice codes: station keys every language says alike" node --test test/notice-codes.test.ts
  fi
  # Symmetric static invariants for the Pion station workspace (pion/station-main/packages/):
  # Comment-stripping scanner (BSD/GNU identical) enforcing:
  # - no polling timers without a `timer:` comment on the line or previous line;
  # - no direct `"proc.run"` / `proc_run(` (use station_sys::proc_spawn), and blocking `shell_sync*`/`shell_call_wait` require `sync:`;
  # - no raw SQLite transaction SQL at statement start in string literals (case-sensitive; allows CREATE TRIGGER and prose/labels);
  # - listeners stay local ("127.0.0.1"/"::1"/"localhost", unix_listen, tcp_listen_fd, or { fd: ... }) and no tunnel names appear.
  if touches '^pion/station-main/packages/|^scripts/check\.sh$'; then
    step "pion station-main: static invariants (timers, proc.run/sync, sqlite tx, local listeners, tunnels)" node --input-type=module -e '
      import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
      import { join } from "node:path";

      const root = "pion/station-main/packages";
      if (!existsSync(root)) process.exit(0);

      function walk(dir, out = []) {
        for (const e of readdirSync(dir)) {
          const p = join(dir, e);
          const st = statSync(p);
          if (st.isDirectory()) walk(p, out);
          else if (e.endsWith(".pion") && !e.endsWith("_test.pion")) out.push(p);
        }
        return out;
      }

      function stripComments(src) {
        let out = "";
        for (let i = 0; i < src.length; ) {
          const c = src[i];
          if (c === "/" && src[i + 1] === "/") {
            let j = src.indexOf("\n", i);
            if (j < 0) j = src.length;
            out += " ".repeat(j - i);
            i = j;
          } else if (c === "/" && src[i + 1] === "*") {
            let j = src.indexOf("*/", i + 2);
            j = j < 0 ? src.length : j + 2;
            out += src.slice(i, j).replace(/[^\n]/g, " ");
            i = j;
          } else if (c === "\"") {
            let j = i + 1;
            while (j < src.length) {
              if (src[j] === "\\") { j += 2; continue; }
              if (src[j] === "\"") { j++; break; }
              j++;
            }
            out += src.slice(i, j);
            i = j;
          } else {
            out += c;
            i++;
          }
        }
        return out;
      }

      const timerRe = /\b(?:effect::sleep_k|sleep_k|sleep_later_k|timer_before|arm_[A-Za-z0-9_]*timer|register_timer|sleep_ms|set_interval|timer_every)\s*\(|\bSchedule::|\bEffect::(?:repeat|forever|sleep)\s*\(/;
      const procRunRe = /"proc\.run"|\bproc_run\s*\(/;
      const syncRe = /\b(?:shell_sync|shell_sync_json|shell_call_wait|sth_shell_sync)\s*\(/;
      const sqlTxRe = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|COMMIT(?:\s+TRANSACTION)?|END(?:\s+TRANSACTION)?|ROLLBACK(?:\s+TRANSACTION)?(?:\s+TO(?:\s+SAVEPOINT)?\s+\S+)?|SAVEPOINT\s+\S+|RELEASE(?:\s+SAVEPOINT)?\s+\S+)\s*$/i;
      const triggerRe = /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i;
      const listenCallRe = /(?:\b(?:tcp_listen|udp_bind)\s*\(|(?:"tcp\.listen"|"udp\.bind"))/g;
      const listenAllowedRe = /(?:\\?")(?:127\.0\.0\.1(?::\d+)?|::1|localhost(?::\d+)?)(?:\\?")|\{\s*(?:\\?")?fd(?:\\?")?\s*:/;
      const nonLocalBindRe = /(?:\\?")(?:0\.0\.0\.0(?::\d+)?|::(?::\d+)?)(?:\\?")/;
      const explicitHostKeyRe = /(?:\\?")host(?:\\?")\s*:/;
      const tunnelRe = /tailcat|ngrok|cloudflared|localtunnel|trycloudflare|tailscale\s+(?:funnel|serve)/i;
      const hasAnnotation = (rawLines, idx, tag) => {
        const re = new RegExp(`(?://[^\\n]*|/\\*[\\s\\S]*?)${tag}:`);
        return re.test(rawLines[idx] ?? "") || (idx > 0 && re.test(rawLines[idx - 1] ?? ""));
      };

      // Extract balanced call text across multiple lines starting from `(` (for `tcp_listen(` / `udp_bind(`)
      // or walking back across newlines to the enclosing `(` (for `"tcp.listen"` / `"udp.bind"` arguments).
      function callTextFrom(code, idx, token) {
        let open = -1;
        if (token.startsWith("\"")) {
          let depth = 0;
          for (let i = idx - 1; i >= 0; i--) {
            const c = code[i];
            if (c === "\"") {
              // Skip backwards over string literal.
              i--;
              while (i >= 0) {
                if (code[i] === "\"") {
                  let bs = 0;
                  for (let k = i - 1; k >= 0 && code[k] === "\\"; k--) bs++;
                  if (bs % 2 === 0) break;
                }
                i--;
              }
              continue;
            }
            if (c === ")") depth++;
            else if (c === "(") {
              if (depth === 0) { open = i; break; }
              depth--;
            }
          }
        } else {
          open = code.indexOf("(", idx);
        }
        if (open < 0 || code[open] !== "(") {
          const end = code.indexOf("\n", idx);
          return code.slice(idx, end < 0 ? code.length : end);
        }
        let depth = 0;
        for (let i = open; i < code.length; i++) {
          const c = code[i];
          if (c === "\"") {
            i++;
            while (i < code.length) {
              if (code[i] === "\\") { i += 2; continue; }
              if (code[i] === "\"") break;
              i++;
            }
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) return code.slice(open, i + 1);
          }
        }
        return code.slice(open);
      }

      const violations = [];
      for (const file of walk(root)) {
        const raw = readFileSync(file, "utf8");
        const rawLines = raw.split("\n");
        const code = stripComments(raw);
        const codeLines = code.split("\n");
        for (let i = 0; i < codeLines.length; i++) {
          const line = codeLines[i];
          const ln = i + 1;
          if (timerRe.test(line) && !hasAnnotation(rawLines, i, "timer")) {
            violations.push(`${file}:${ln}: no polling timers without timer: (${rawLines[i].trim()})`);
          }
          if (procRunRe.test(line)) {
            violations.push(`${file}:${ln}: no proc.run on main loop`);
          }
          if (syncRe.test(line) && !hasAnnotation(rawLines, i, "sync")) {
            violations.push(`${file}:${ln}: no unmarked blocking shell sync calls (${rawLines[i].trim()})`);
          }
          for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
            const lit = m[1];
            if (triggerRe.test(lit)) continue;
            for (const stmt of lit.split(";")) {
              if (sqlTxRe.test(stmt)) {
                violations.push(`${file}:${ln}: no raw SQLite transaction SQL (use sql_db): "${lit}"`);
                break;
              }
            }
          }
          if (tunnelRe.test(line)) {
            violations.push(`${file}:${ln}: no tunnel into a station (${rawLines[i].trim()})`);
          }
        }
        for (const m of code.matchAll(listenCallRe)) {
          const token = m[0];
          const call = callTextFrom(code, m.index, token);
          const ln = code.slice(0, m.index).split("\n").length;
          // `client/shell` `"tcp.listen"` is hardcoded to 127.0.0.1 or inherited fd in Rust (`client/shell/src/net.rs` `"tcp.listen"`);
          // allow it unless an explicit non-local address or `"host":` key appears in the call.
          const isShellTcpListen = token === "\"tcp.listen\"" && !explicitHostKeyRe.test(call);
          if (nonLocalBindRe.test(call) || (!isShellTcpListen && !listenAllowedRe.test(call))) {
            violations.push(`${file}:${ln}: listeners on this machine only (${rawLines[ln - 1].trim()})`);
          }
        }
      }
      if (violations.length > 0) {
        console.error(violations.join("\n"));
        process.exit(1);
      }
    '
  fi
  # The base in MoonBit (libs/base/AGENTS.md) knows no program: its packages import their own and MoonBit's core, and
  # say neither still.fail's name nor a program's but where the script's NAMED lets one be. And its mesh's words are
  # what the device base's own make (client/core-ts/src/lang.zh.json, lang.en.json).
  if touches '^libs/base/|^scripts/mb-base\.ts$'; then
    step "the base in MoonBit knows no program" node scripts/mb-base.ts
  fi
  if touches '^libs/base/|^client/core-ts/src/lang\.(zh|en)\.json$|^scripts/mb-base-words\.ts$'; then
    step "the base in MoonBit says the device base's words" node scripts/mb-base-words.ts --check
  fi
  # And its reader of an event stream reads as the device base's in TypeScript does (client/core-ts/src/sse.ts), which
  # stays: the cases its tests hold it to (libs/base/src/wire/sse_made_test.mbt) are what that reader gives.
  if touches '^libs/base/src/wire/|^client/core-ts/src/sse\.ts$|^scripts/mb-base-sse\.ts$'; then
    step "the base in MoonBit reads an event stream as the device base does" node scripts/mb-base-sse.ts --check
  fi
  # Stop unilateral drift in station/src while cutting over to pion/station-main (scripts/station-pion-sync.ts).
  if { [ "$mode" = push ] || [ "$mode" = full ]; } && touches '^station/src/|^scripts/station-pion-sync\.ts$'; then
    step "station/src synced with pion/station-main" node scripts/station-pion-sync.ts "$range"
  fi
  if [ $tests_ran = 0 ] && touches '^scripts/station-pion-sync\.ts$|^test/station-pion-sync\.test\.ts$'; then step "station pion sync guard test" node --test test/station-pion-sync.test.ts; fi
  # The Node -> Pion parity audit holds its own rules to its fixtures and goldens (pion/station-host/AGENTS.md).
  if { [ "$mode" = push ] || [ "$mode" = full ]; } && touches '^station/(src|test)/|^pion/station-host/|^pion/station-main/packages/|^pion/station/packages/'; then
    step "Node -> Pion parity audit self-test" python3 pion/station-host/scripts/parity_audit.py --self-test
  fi
  # The stable channel's release notes (scripts/changelog.ts): each one read as CI will.
  if touches '^docs/releases/|^scripts/changelog\.ts$'; then step "release notes" sh -c 'node scripts/changelog.ts --stable > /dev/null'; fi
  if touches "$ts_root"; then step "typecheck: scripts and tests" after root after core pnpm exec tsgo -p tsconfig.json; fi
  if touches "$ts_web" || touches "$web_reads"; then
    # The web reads the core's own files (its Markdown, client/core-ts/src/markdown.ts), which read the core's packages.
    prep core deps client/core-ts
    step "typecheck: web" after root after core pnpm exec tsgo -p web/tsconfig.json
    [ -f web/src/core/iroh-pkg/.stand-in ] && later "web against the real iroh wasm"
  fi
  if touches "$ts_cloud"; then
    step "typecheck: cloud" after cloud after cloud-types sh -c 'cd cloud && pnpm run check'
  fi
  # The TypeScript core: its own tsconfig.
  # (with the station's deps: what the core imports of the station's imports its packages, effect among them)
  if touches "$ts_core" || touches "$core_station"; then prep core deps client/core-ts; prep station deps station; step "typecheck: core-ts" after core after station sh -c 'cd client/core-ts && pnpm exec tsgo --noEmit'; fi
  if touches "$ts_core|^client/math/|^pion/ui/packages/sf_assets_data/src/math_glyphs\\.pion$"; then prep core deps client/core-ts; step "shared math alphabet" after core node client/core-ts/scripts/math-font.ts --check; fi
  if touches "$ts_core|^client/fixtures/math\\.json$"; then prep core deps client/core-ts; step "shared math fixture" after core node client/core-ts/scripts/math-fixture.ts --check; fi
  # What makes the views writes only on what it made, never on what it was given (「谁能改什么」).
  if touches '^client/core-ts/(src|scripts)/'; then prep core deps client/core-ts; step "core writes on its own" after core node client/core-ts/scripts/writes.ts --check; fi
  # Nothing that answers the app reads a station's chats whole: the chat table is read by what a view shows.
  if touches '^client/core-ts/(src|scripts)/'; then step "core reads no chat list whole" after core node client/core-ts/scripts/whole-lists.ts --check; fi
  # The core's base (the device's mesh, what runs a client) imports nothing of what still.fail does with it; what is
  # built into the apps with the core (the apps' core entry, client/hermes-host/core, and the web's sources) imports its words through i18n.ts;
  # and no code file of the repository loads the base's own words without still.fail's over them (i18n.ts): any of
  # them may come to, a station's too, so it is run for a change to any (it parses only the few that name such a file).
  if touches '^client/core-ts/(src|scripts)/|^client/i18n/|^client/hermes-host/core/|^web/src/|\.[cm]?[jt]sx?$'; then prep core deps client/core-ts; step "core base stands apart" after core node client/core-ts/scripts/base.ts --check; fi

fi

if [ $full = 1 ]; then
  # `stillfail admin`, through stillfail-cli (its test is one of those, run alone where only the commands changed).
  if part ts && [ $tests_ran = 0 ] && touches_but '^bin/(stillfail|stillfail\.(cmd|ps1)|admin-cli\.ts)$|^pion/cli/' '^pion/cli/.*(_test\.pion|\.md)$'; then step "stillfail admin wrapper test" node scripts/native.ts run cli -- node --test test/stillfail-admin-wrapper.test.ts; fi
  # The TypeScript core's own tests; its mesh tests on a simulated network, a few over the station's addon, prebuilt (its
  # package.json). Its side run's (real relays, networks made up at random) are scripts/side.sh's.
  # Run whenever one of what they read changed (the list `remembered` keys them by): a change to the words alone
  # (client/i18n) broke them on main unseen (2026-10-17, a28f78496).
  # (core-ts's tests import the station's (test/rigs.test.ts its rig's grants, which import effect): its deps too, or a
  # change that runs core-ts's tests alone fails rigs.test.ts at its import, #5386's check-linux 42962214582, 2026-11-11)
  # One slice of them, or all (STILLFAIL_CORE_SHARD="<i>/<n>": the files dealt by what each costs, the longest first,
  # each onto the slice with the least: scripts/core-slice.sh). CI runs them in slices on Linux runners of their own
  # (pipeline.yml, check-core), as the station's: in check-linux beside the rest of ts they went from 3.5 to past its
  # five minutes as files were added (179 files; main 6045382883 cancelled at 5:05, 43272321433, 2026-11-12).
  # (core_test_paths and core_test_inputs: above, beside what the core imports of the station's)
  if part core-tests && touches "$core_test_paths"; then
    prep core deps client/core-ts; prep station deps station
    slice=${STILLFAIL_CORE_SHARD:-}
    # Node --test sorts its file arguments; run-files preserves the slice's longest-first order.
    # shellcheck disable=SC2016 # the command's own variables, expanded by its shell
    remembered "tests: core-ts${slice:+ $slice}" "$core_test_inputs" after core after station env CORE_SLICE="$slice" sh -c 'cd client/core-ts && files=$(sh ../../scripts/core-slice.sh "${CORE_SLICE:-0/1}") && [ -n "$files" ] && node ../../scripts/native.ts run mesh pion-harness -- node ./test/run-files.mjs $files'
  fi
  # The station: it and its tests run whenever it, one of its native parts (the Pion reader's sources and the shell's
  # Cargo files among them, as plan.sh's station says them) or the words it says changed (station_paths and
  # station_paths_but: scripts/plan.sh reads them from these lines for CI's check-station).
  station_paths='^station/|^shared/|^vendor/|^client/i18n/|^client/core-ts/src/features\.ts$|^client/shell/|^libs/mesh-transport/|^rules/(js|src)/|^pion/rules/js/|^rules/moon\.mod$|^scripts/native\.ts$|^scripts/station-slice\.sh$|^scripts/check\.sh$|^client/Cargo\.(toml|lock)$|^pion/station/(packages|pion\.(toml|lock)|TOOLCHAIN|scripts/)|^pion/base/packages/base_codec/|^pion/cli/|^bin/stillfail$'
  # (of the Pion reader's sources, its own tests and READMEs, which no station test runs: as plan.sh's station leaves them)
  station_paths_but='^pion/(station|base/packages/base_codec)/(.*_test\.(pion|c)|(.*/)?README\.md)$'
  # Its tests' native parts, prebuilt (mesh addon, runner, the reader, and for darwin-arm64 and linux-x64 the Rust
  # station's archive command and the launcher).
  station_natives="mesh runner pion-reader cli"
  case "$(uname -s)-$(uname -m)" in Darwin-*|Linux-x86_64) station_natives="mesh runner archive-rs launcher pion-reader cli" ;; esac
  if part station && touches_but "$station_paths" "$station_paths_but"; then
    prep station deps station
    step "typecheck: station" after station sh -c 'cd station && pnpm exec tsgo --noEmit'
    # The station's time is its Clock's (写法): the machine's only through ops/fibers.ts' wall.
    step "station: time through its clock" sh -c '! git grep -nE "Date\.now\(|new Date\(\)|setTimeout\(|setInterval\(" -- station/src ":!station/src/ops/fibers.ts"'
  fi
  # The station's tests (station/test): every file, or one slice of them (STILLFAIL_STATION_SHARD="<i>/<n>": the
  # files dealt by what each costs, the longest first, each onto the slice with the least: scripts/station-slice.sh). CI runs them in slices on Linux runners of their own (pipeline.yml,
  # check-station), not on macos-ci: four runners share that Mac, the tests took 2.3 to 4.1 minutes there by what else
  # ran, and three checks at once went past the job's five (6 of some 18 in half a day, 2026-11-09; the files doubled
  # in the five days before). A machine to itself, a slice takes the same every run.
  if part station-tests && touches_but "$station_paths" "$station_paths_but"; then
    prep station deps station
    slice=${STILLFAIL_STATION_SHARD:-}
    # Node --test sorts its file arguments; run-files preserves the slice's longest-first order.
    # (STILLFAIL_NODE_TEST_JOBS: that many files at a time rather than Node's own count)
    # shellcheck disable=SC2016 # the command's own variables, expanded by its shell
    remembered "tests: station${slice:+ $slice}" "station shared client/i18n client/shell libs/mesh-transport vendor rules/js pion/rules/js rules/src rules/moon.mod scripts/native.ts scripts/station-slice.sh pion/station pion/base/packages/base_codec pion/cli bin/stillfail client/Cargo.toml client/Cargo.lock" after station env STATION_SLICE="$slice" STATION_NATIVES="$station_natives" sh -c 'cd station && files=$(sh ../scripts/station-slice.sh "${STATION_SLICE:-0/1}") && [ -n "$files" ] && node ../scripts/native.ts run $STATION_NATIVES -- node ./test/run-files.mjs $files'
  fi
  # The Pion station's real-process closed loop (G3, station/side/pion-station-sessions-host-e2e.test.ts): the
  # prebuilt stillfail-station-pion (pion/station-host on Linux and macOS, so STILLFAIL_STATION_HOST=1 holds it to
  # what the host does) with STILLFAIL_PION_SESSIONS_HOST=1 running real stillfail-runner turns, a handover and a
  # fail-stop, in seconds (none of them skipped: a skip fails it; each test held to 15 s). Part station: CI's
  # check-base, in gate.needs, runs it on every branch where what it runs changed (g3_paths; the binaries come from
  # this run's natives jobs when their keys changed, plan.sh's station).
  g3_paths='^pion/station-main/|^pion/station-host/|^pion/plugin_registry/packages/plugin_registry/|^pion/plugin_sdk/packages/plugin_proto/|^pion/station/(TOOLCHAIN$|pion\.(toml|lock)$|scripts/|packages/)|^pion/rules/packages/|^pion/sched/packages/sched_core/|^pion/base/packages/base_codec/|^station/side/pion-station-sessions-host-e2e\.test\.ts$|^station/native/(runner|mesh)/|^station/src/mesh/endpoint\.ts$|^station/test/(setup-env\.mjs|left-running\.ts|pion-pinned\.ts|sessions-host-ops\.json)$|^client/shell/|^client/Cargo\.(toml|lock)$|^libs/mesh-transport/|^client/i18n/(catalog/[^/]+/station\.json|brand\.ts)$|^vendor/|^scripts/(native\.ts|check\.sh)$'
  g3_paths_but='^pion/.*(_test\.(pion|c)|/(README|AGENTS|CLAUDE)\.md)$|^pion/station-host/(.*/)?(tests|integration)/'
  case "$(uname -s)-$(uname -m)" in Darwin-arm64|Linux-x86_64) g3_host=1 ;; *) g3_host="" ;; esac
  if part station && [ -n "$g3_host" ] && touches_but "$g3_paths" "$g3_paths_but"; then
    prep station deps station
    remembered "tests: Pion station sessions host (G3)" "pion/station-main pion/station-host pion/plugin_registry/packages/plugin_registry pion/plugin_sdk/packages/plugin_proto pion/station pion/rules/packages pion/sched/packages/sched_core pion/base/packages/base_codec station/side/pion-station-sessions-host-e2e.test.ts station/native/runner station/native/mesh station/src/mesh/endpoint.ts station/test/setup-env.mjs station/test/left-running.ts station/test/pion-pinned.ts station/test/sessions-host-ops.json client/shell client/Cargo.toml client/Cargo.lock libs/mesh-transport client/i18n vendor scripts/native.ts" after station sh -c 'cd station && tap=$(mktemp) && STILLFAIL_PION_SESSIONS_HOST=1 STILLFAIL_STATION_HOST=1 node ../scripts/native.ts run mesh runner pion-reader station-pion -- node --disable-warning=ExperimentalWarning --import ./test/setup-env.mjs --test --test-reporter=tap --test-timeout=15000 side/pion-station-sessions-host-e2e.test.ts > "$tap" 2>&1; rc=$?; cat "$tap"; grep -qx "# skipped 0" "$tap" || { echo "G3: a case was skipped, none may be"; rc=1; }; rm -f "$tap"; exit $rc'
  fi
  # stillfail-cli (pion/cli): each job's stillfail-job, built for this machine and driven against a stand-in station, and
  # `stillfail` through bin/stillfail, held call by call to the sh it was.
  if part station && [ -n "$g3_host" ] && touches '^pion/cli/|^bin/stillfail$|^pion/station/(TOOLCHAIN|scripts/ensure-pionc\.sh)$'; then
    step "pion/cli: stillfail-cli's checks, build, stillfail-job and stillfail tests" bash pion/cli/scripts/test.sh
  fi
  # The usage stream exercises the real station reader and the client together. Keep it out of either side's own
  # typecheck and prepare both sides before checking and running it, including on a fresh checkout.
  if part station && touches '^station/(src/|integration/|test/setup-env\.mjs$)|^client/core-ts/(src/|test/(helpers|station-fixture)\.ts$)|^scripts/check\.sh$'; then
    prep station deps station
    prep core deps client/core-ts
    step "tests: station and core usage stream" after station after core sh -c 'cd station && pnpm exec tsgo -p integration/tsconfig.json && node ../scripts/native.ts run pion-reader -- node --disable-warning=ExperimentalWarning --import ./test/setup-env.mjs --test --test-timeout=30000 integration/usage-client-stream.test.ts'
  fi
  # The native parts' own tests, where their Rust changed (the mesh addon's: the vendored crates it patches in, too;
  # STILLFAIL_SKIP_RUST_TESTS leaves these and the core's Rust below out).
  for crate in launcher runner mesh rescue screen screen-linux; do
    also='^$'; [ $crate = mesh ] && also='^vendor/|^client/shell/src/(mesh|screen_dgram)\.rs$|^libs/mesh-transport/'
    if rust_part station && rust_tests && rust_crate "$crate" && { touches "^station/native/$crate/" || touches "$also"; }; then
      inputs="station/native/$crate"; [ $crate = mesh ] && inputs="$inputs vendor client/shell/src/mesh.rs client/shell/src/screen_dgram.rs libs/mesh-transport"; [ $crate = launcher ] && inputs="$inputs .node-version"
      if has cargo; then remembered "Rust: station/native/$crate" "$inputs" heavy cargo_test "station/native/$crate" --locked -q; else later "Rust: station/native/$crate"; fi
    fi
  done
  # still.fail Helper (Swift, station/native/helper and the PermissionFlow/serve-sim it uses): built where it changed, on a Mac
  # (Linux runners ship a swift too, but the Helper only builds for macOS).
  if part station && [ "$(uname -s)" = Darwin ] && touches '^station/native/helper/|^vendor/(PermissionFlow|serve-sim)/' && has swift; then step "Swift: station/native/helper" node scripts/native.ts path helper; fi
  if rust_part core && rust_tests && rust_crate mesh-transport && touches '^libs/mesh-transport/'; then
    if has cargo; then remembered "Rust: mesh transport" "libs/mesh-transport vendor/noq-udp" heavy cargo_test libs/mesh-transport --lib -q; else later "Rust: mesh transport"; fi
  fi
  # The core's native shells (client/shell for Android, client/iroh-wasm for the web).
  if rust_part core && rust_tests && rust_crate client && touches '^client/(shell|iroh-wasm)/|^libs/mesh-transport/|^client/Cargo\.(toml|lock)$|^vendor/'; then
    if has cargo; then remembered "Rust: client" "client libs/mesh-transport vendor" heavy cargo_test client --workspace --features stillfail-shell/station -q; else later "Rust: client"; fi
  fi
  if rust_part core && rust_tests && rust_crate pdf-wasm && touches '^client/pdf-wasm/'; then
    if has cargo; then remembered "Rust: client/pdf-wasm" "client/pdf-wasm" heavy cargo_test client/pdf-wasm --locked -q; else later "Rust: client/pdf-wasm"; fi
  fi
fi

report
if [ -n "$failed" ]; then
  echo "failed:$failed"
  [ $full = 0 ] && echo "(fix it; or, knowing why, skip once with git's --no-verify)"
  exit 1
fi
