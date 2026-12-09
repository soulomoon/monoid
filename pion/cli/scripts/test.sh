#!/usr/bin/env bash
# `pion/cli`'s checks: `pionc fmt --check` + `check` + `test`, then the real `stillfail-cli` built for this machine and
# driven as a job drives it, against a stand-in station door (scripts/fake_station.py): notify (words, stdin's raw
# bytes, cmd.exe's and the shell's special characters), screen and show (waiting, the order of take/run/give, an
# error, exit codes passed on, the screen given back when told to stop), the usage, and the names it answers to. Then
# `stillfail` through bin/stillfail, call by call as the sh it was (scripts/parity-stillfail.sh), and a replacement and
# its revert for real, each handed over to a running launcher's stand-in.
set -euo pipefail

CLI_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$CLI_DIR/../.." && pwd)"
ENV_OUT="$(sh "$ROOT/pion/station/scripts/ensure-pionc.sh" --print-env)" || exit $?
eval "$ENV_OUT"

echo "=== [1/4] pionc fmt / check / test ==="
# std/* at the compiler's own revision (pion/station/TOOLCHAIN): the runtime and its std built from one commit.
pin="$(tr -d '[:space:]' < "$ROOT/pion/station/TOOLCHAIN")"
if grep -E '^rev = ' "$CLI_DIR/pion.lock" | grep -v "\"$pin\"" >/dev/null; then
  echo "FAIL: pion/cli/pion.lock pins std/* away from pion/station/TOOLCHAIN ($pin)" >&2
  exit 1
fi
"$PIONC" fmt --check "$CLI_DIR"
"$PIONC" check --json "$CLI_DIR" >/dev/null
"$PIONC" test --json "$CLI_DIR" >/dev/null

work="$(mktemp -d "${TMPDIR:-/tmp}/stillfail-cli-test.XXXXXX")"
server=""
cleanup() {
  [ -n "$server" ] && kill "$server" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "=== [2/4] build stillfail-cli ==="
mkdir -p "$work/bin"
CLI_HOST_CC=1 bash "$CLI_DIR/scripts/build.sh" "" "$work/stillfail-cli" >/dev/null
cp "$work/stillfail-cli" "$work/bin/stillfail-job"
echo "built: $("$work/stillfail-cli" --version) ($(wc -c < "$work/stillfail-cli" | tr -d ' ') bytes)"
[ "$("$work/stillfail-cli" --version)" = "stillfail-cli 0.1.0" ]

echo "=== [3/4] stillfail-job against a stand-in station ==="
fail() { echo "FAIL: $*" >&2; [ -f "$work/log" ] && cat "$work/log" >&2; exit 1; }
hex() { printf '%s' "$1" | od -An -tx1 -v | tr -d ' \n'; }
# A station whose /jobs/screen answers `take` with $1's answers in turn.
station() {
  [ -n "$server" ] && { kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; }
  rm -f "$work/log" "$work/port"
  : > "$work/log"
  python3 "$CLI_DIR/scripts/fake_station.py" "$work/log" "$work/port" "$1" &
  server=$!
  for _ in $(seq 1 100); do [ -s "$work/port" ] && break; sleep 0.05; done
  [ -s "$work/port" ] || fail "the stand-in station did not start"
  port="$(cat "$work/port")"
  export STILLFAIL_JOB_TOKEN="tok-1" STILLFAIL_JOB_NOTIFY="http://127.0.0.1:$port/jobs/notify"
  export STILLFAIL_JOB_SCREEN="http://127.0.0.1:$port/jobs/screen"
}
job() { PATH="$work/bin:$PATH" stillfail-job "$@"; }

station '{"screen":"yours"}'
job notify half way there || fail "notify with words"
special='direct & 100% "ok" ^ <done> |x| $HOME `id` \\ '\''q'\'''
job notify "$special" || fail "notify with special characters"
printf 'a\0b\r\n\377z' | job notify || fail "notify from stdin"
# (near the station's 64 KiB limit: one request, whole)
big="$(head -c 61440 /dev/zero | tr '\0' 'x')"
job notify "$big" || fail "a 60 KiB notify"
want="/jobs/notify Bearer_tok-1 text/plain;_charset=utf-8 $(hex 'half way there')
/jobs/notify Bearer_tok-1 text/plain;_charset=utf-8 $(hex "$special")
/jobs/notify Bearer_tok-1 text/plain;_charset=utf-8 6100620d0aff7a
/jobs/notify Bearer_tok-1 text/plain;_charset=utf-8 $(hex "$big")"
[ "$(cat "$work/log")" = "$want" ] || fail "notify bodies"
if STILLFAIL_JOB_NOTIFY="http://127.0.0.1:$port/fail" job notify x 2>"$work/err"; then fail "a refused notify ended 0"; fi
grep -q 'the station answered 400: {"error":"unknown job"}' "$work/err" || fail "refusal said: $(cat "$work/err")"
if STILLFAIL_JOB_NOTIFY= job notify x 2>"$work/err"; then fail "notify outside a job ended 0"; fi
grep -q 'STILLFAIL_JOB_NOTIFY' "$work/err" || fail "no notify URL said: $(cat "$work/err")"

usage="usage: stillfail-job notify <words> | stillfail-job screen <command>... | stillfail-job show <command>..."
set +e
job 2>"$work/err"; code=$?
set -e
[ "$code" = 2 ] && [ "$(cat "$work/err")" = "$usage" ] || fail "usage ($code): $(cat "$work/err")"
set +e
job screen 2>"$work/err"; code=$?
set -e
[ "$code" = 2 ] && [ "$(cat "$work/err")" = "usage: stillfail-job screen <command>..." ] || fail "screen usage ($code)"

# A station from before the screen: the command as it is, its code passed on.
set +e
STILLFAIL_JOB_SCREEN= job screen sh -c 'exit 5'; code=$?
set -e
[ "$code" = 5 ] || fail "screen without a station's screen: $code"

# Waiting (said once per holder), then the screen: take, take, take, the command, give; its code passed on.
station '{"screen":"waiting","place":1,"who":"job a (s1)"};{"screen":"waiting","place":1,"who":"job a (s1)"};{"screen":"waiting","place":1,"who":"job b (s2)"};{"screen":"yours"}'
set +e
job screen sh -c "echo ran >> '$work/log'; exit 3" 2>"$work/err"; code=$?
set -e
[ "$code" = 3 ] || fail "screen's code: $code"
[ "$(cat "$work/err")" = "stillfail-job screen: waiting for the screen (job a (s1))
stillfail-job screen: waiting for the screen (job b (s2))" ] || fail "waiting said: $(cat "$work/err")"
steps="$(cut -d' ' -f1,4 "$work/log" | sed -E 's/ (74616b65|67697665)20[0-9a-f]*$/ \1/')"
[ "$steps" = "/jobs/screen 74616b65
/jobs/screen 74616b65
/jobs/screen 74616b65
/jobs/screen 74616b65
ran
/jobs/screen 67697665" ] || fail "screen's order: $steps"
pid_hex="$(grep -m1 '^/jobs/screen' "$work/log" | cut -d' ' -f4)"
grep -q "^/jobs/screen .* ${pid_hex/74616b65/67697665}\$" "$work/log" || fail "give for the pid taken for"

# show: the screen given back before the command runs.
station '{"screen":"yours"}'
job show sh -c "echo ran >> '$work/log'" || fail "show"
[ "$(cut -d' ' -f1,4 "$work/log" | sed -E 's/ (74616b65|67697665)20[0-9a-f]*$/ \1/')" = "/jobs/screen 74616b65
/jobs/screen 67697665
ran" ] || fail "show's order: $(cat "$work/log")"

# An error from the station: said, ended 1, the command not run.
station '{"error":"unknown job"}'
set +e
job screen sh -c "echo ran >> '$work/log'" 2>"$work/err"; code=$?
set -e
[ "$code" = 1 ] && [ "$(cat "$work/err")" = 'stillfail-job screen: {"error":"unknown job"}' ] || fail "error ($code): $(cat "$work/err")"
grep -q '^ran$' "$work/log" && fail "ran after an error"

# Told to stop while the command runs: the command ended, the screen given back, 128 + the signal.
station '{"screen":"yours"}'
PATH="$work/bin:$PATH" stillfail-job screen sh -c "echo started \$\$ >> '$work/log'; exec sleep 600" &
jobpid=$!
for _ in $(seq 1 100); do grep -q '^started ' "$work/log" && break; sleep 0.05; done
child="$(sed -n 's/^started //p' "$work/log")"
[ -n "$child" ] || fail "the command did not start"
kill -TERM "$jobpid"
set +e
wait "$jobpid"; code=$?
set -e
[ "$code" = 143 ] || fail "stopped screen's code: $code"
tail -1 "$work/log" | grep -q '^/jobs/screen .* 67697665' || fail "the screen not given back when stopped"
kill -0 "$child" 2>/dev/null && fail "the command outlived stillfail-job"

# Told to stop while a command that ignores SIGTERM runs: it is killed, the screen given back all the same.
station '{"screen":"yours"}'
PATH="$work/bin:$PATH" stillfail-job screen sh -c "trap '' TERM; echo started \$\$ >> '$work/log'; while :; do sleep 1; done" &
jobpid=$!
for _ in $(seq 1 100); do grep -q '^started ' "$work/log" && break; sleep 0.05; done
child="$(sed -n 's/^started //p' "$work/log")"
[ -n "$child" ] || fail "the stubborn command did not start"
kill -TERM "$jobpid"
set +e
wait "$jobpid"; code=$?
set -e
[ "$code" = 143 ] || fail "stopped stubborn screen's code: $code"
tail -1 "$work/log" | grep -q '^/jobs/screen .* 67697665' || fail "the screen not given back for a stubborn command"
kill -0 "$child" 2>/dev/null && fail "the stubborn command outlived stillfail-job"

# show, and a job with no screen (no STILLFAIL_JOB_SCREEN), told to stop: the command ended too, 128 + the signal.
for how in show bare; do
  station '{"screen":"yours"}'
  : > "$work/log"
  if [ "$how" = show ]; then
    PATH="$work/bin:$PATH" stillfail-job show sh -c "echo started \$\$ >> '$work/log'; exec sleep 600" &
  else
    STILLFAIL_JOB_SCREEN= PATH="$work/bin:$PATH" stillfail-job screen sh -c "echo started \$\$ >> '$work/log'; exec sleep 600" &
  fi
  jobpid=$!
  for _ in $(seq 1 100); do grep -q '^started ' "$work/log" && break; sleep 0.05; done
  child="$(sed -n 's/^started //p' "$work/log")"
  [ -n "$child" ] || fail "$how: the command did not start"
  kill -TERM "$jobpid"
  set +e
  wait "$jobpid"; code=$?
  set -e
  [ "$code" = 143 ] || fail "stopped $how's code: $code"
  kill -0 "$child" 2>/dev/null && fail "$how: the command outlived stillfail-job"
done

# Its other names: ember-job, and stillfail-cli job.
station '{"screen":"yours"}'
cp "$work/stillfail-cli" "$work/bin/ember-job"
PATH="$work/bin:$PATH" ember-job notify old name || fail "ember-job"
"$work/stillfail-cli" job notify by cli || fail "stillfail-cli job"
[ "$(cut -d' ' -f4 "$work/log")" = "$(hex 'old name')
$(hex 'by cli')" ] || fail "other names' notices"
set +e
"$work/stillfail-cli" 2>/dev/null; code=$?
set -e
[ "$code" = 2 ] || fail "stillfail-cli with nothing: $code"

echo "=== [4/4] stillfail ==="
bash "$CLI_DIR/scripts/parity-stillfail.sh" "$work/stillfail-cli"
# Run with no script before it: by its own name, with a product's after it, and as a link of a product's name.
mkdir -p "$work/home/bin"
# (by its real path, which is where the program finds itself)
home="$(cd "$work/home" && pwd -P)"
app="$home/.monoid/app"
mkdir -p "$app/station" "$app/mesh/target/release"
cp "$work/stillfail-cli" "$app/station/stillfail-cli"
printf '#!/bin/sh\necho "$*"\n' > "$app/mesh/target/release/stillfail-station"
chmod +x "$app/mesh/target/release/stillfail-station"
ln -s "$app/station/stillfail-cli" "$home/bin/stillfail"
ln -s "$app/station/stillfail-cli" "$home/bin/ember"
said() { env -i HOME="$home" PATH="/usr/bin:/bin" "$@" 2>&1 || true; }
[ "$(said "$app/station/stillfail-cli" status)" = "status --data $home/.monoid" ] || fail "stillfail-cli status: $(said "$app/station/stillfail-cli" status)"
[ "$(said "$app/station/stillfail-cli" start --port 1)" = "run --app $app --data $home/.monoid --port 1" ] || fail "stillfail-cli start: $(said "$app/station/stillfail-cli" start --port 1)"
[ "$(said "$app/station/stillfail-cli" stillfail station id)" = "id --data $home/.monoid" ] || fail "stillfail-cli stillfail"
[ "$(said "$app/station/stillfail-cli" monoid heap)" = "heap --data $home/.monoid" ] || fail "stillfail-cli monoid"
[ "$(said "$home/bin/stillfail" status)" = "status --data $home/.monoid" ] || fail "a link named stillfail"
[ "$(said "$home/bin/ember" status)" = "status --data $home/.monoid" ] || fail "a link named ember"
[ "$(said "$app/station/stillfail-cli" move /x)" = "stillfail move: run it as $app/bin/stillfail move" ] || fail "stillfail-cli move: $(said "$app/station/stillfail-cli" move /x)"
[ "$(said env STILLFAIL_REPLACE_APP=/x STILLFAIL_STATION_BIN=/bin/echo "$app/station/stillfail-cli" start)" = "run --app /x --data $home/.monoid" ] || fail "STILLFAIL_REPLACE_APP"

# A replacement for real, and --revert: a launcher's `update` (the stage made from the bundle, the hold and the revert
# written down) and a launcher running that takes each handover (SIGUSR2: a new start in station.json).
r="$work/replace"
mkdir -p "$r/data/app/station" "$r/data/run" "$r/bundle/bin" "$r/bundle/station"
echo old > "$r/data/app/station/main.js"
echo new > "$r/bundle/station/main.js"
: > "$r/bundle/bin/stillfail"
cat > "$r/update" <<'UPDATE'
#!/bin/sh
echo "$*" >> "$LOG"
stage="" source=""
while [ $# -gt 0 ]; do
  case "$1" in --stage) stage=$2; shift ;; --source) source=$2; shift ;; esac
  shift
done
[ -z "$stage" ] || { rm -rf "$stage"; cp -R "$source" "$stage"; echo '{}' > "$stage/OVERRIDE"; }
UPDATE
cat > "$r/stillfail-station" <<'LAUNCHER'
n=1000
said() { printf '{"pid":%s,"startedAt":%s,"version":"0.1.1","handoff":1,"drain":1}\n' "$$" "$n" > "$DATA/run/station.json"; }
trap 'n=$((n + 1)); said' USR2
said
while :; do sleep 0.05; done
LAUNCHER
chmod +x "$r/update"
DATA="$r/data" sh "$r/stillfail-station" &
launcher=$!
for _ in $(seq 1 100); do [ -s "$r/data/run/station.json" ] && break; sleep 0.05; done
rp() { env -i HOME="$home" PATH="/usr/bin:/bin" LOG="$r/log" STILLFAIL_STATION_BIN="$r/update" STILLFAIL_DATA="$r/data" \
  STILLFAIL_REPLACE_APP="$r/data/app" STILLFAIL_REPLACE_POLL=0.05 STILLFAIL_REPLACE_WAIT=100 "$work/stillfail-cli" stillfail replace "$@"; }
rp "$r/bundle" --until-pr 9 > "$r/out" 2>&1 || { kill "$launcher"; fail "replace: $(cat "$r/out")"; }
[ "$(cat "$r/data/app/station/main.js")" = new ] && [ "$(cat "$r/data/app.before-replace/station/main.js")" = old ] \
  && [ ! -e "$r/data/app.old" ] && [ ! -e "$r/data/app.new" ] && [ ! -e "$r/data/run/install.lock" ] || { kill "$launcher"; fail "replace left $(ls "$r/data")"; }
grep -q '"startedAt":1001' "$r/data/run/station.json" || { kill "$launcher"; fail "replace: no handover"; }
rp --revert > "$r/out" 2>&1 || { kill "$launcher"; fail "revert: $(cat "$r/out")"; }
kill "$launcher"
[ "$(cat "$r/data/app/station/main.js")" = old ] && [ ! -e "$r/data/app.before-replace" ] && [ ! -e "$r/data/app.old" ] || fail "revert left $(ls "$r/data")"
grep -q '"startedAt":1002' "$r/data/run/station.json" || fail "revert: no handover"
[ "$(cat "$r/log")" = "update --replace-prepare --app $r/data/app --data $r/data --stage $r/data/app.new --source $r/bundle
update --replace-wait --direct --app $r/data/app --data $r/data --until pr:9
update --replace-reconcile-revert --data $r/data" ] || fail "the launcher was asked: $(cat "$r/log")"
[ "$(cat "$r/out")" = "stillfail replace: reverted to official backup" ] || fail "revert said: $(cat "$r/out")"
echo "[PASS] pion/cli"
