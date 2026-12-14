#!/bin/bash
# Records replay traces again, one command, nothing kept by hand: for each TRACE (e2e/traces/TRACE.trace) its test in
# packages/sfreplay_flows (the one whose flow starts at sfreplay::trace("TRACE")) is run with FLOW_EMIT, which writes
# its steps as a scripted run (packages/sfreplay/src/emit.pion); the Linux app runs that script against a local
# still.fail of its own (scripts/e2e-local.sh up) under Xvfb with MBUI_CORE_TRACE=1 and MBUI_TEXT_RECORD=1; its log
# becomes the trace again (scripts/trace.mjs make: what is this machine's taken out, refused if any is left), what
# changed of its asks is said (trace.mjs diff), and the test is run over the new trace.
#
#   pion/app/scripts/rerecord.sh TRACE…      in the order given, in one run of the app's core (they share a mark)
#
# Change a page a recorded flow goes through, and record its trace again with this: never pin its replay as known red.
#
# Its host is Linux's (scripts/linux.sh on the Pion core; STILLFAIL_RERECORD=1:
# packages/stillfail_host_rerecord, the one app that takes scripted runs, which no release carries), whose text
# the trace keeps (textrec): a replay lays out with the recording's own text answers, so it is the same on every
# machine. A flow made on a Mac's window (its trace's settings `platform` 0, `inset` 1: the wide ones) is the Mac's
# to record: refused here.
#
# A trace is the run of the steps its test writes over it: where the test writes others over the new trace (a wait for
# a page sliding in that the old trace's run never slid), the trace is recorded again by them, till they are the same;
# the take is said in the trace's head (`round`), and a third take is warned of, as the steps then follow the timing.
# Recorded elsewhere (RERECORD_DRIVES), RERECORD_EMIT_ONLY=1 with RERECORD_DRIVES says the same of the trace brought back.
#
# Steps from a test the app has outgrown: over its old trace the test may stop before its end (the app asks what the
# run never answered), its script written only that far. That part is recorded, and the test asked for its steps
# again over the new trace, which goes further each round, until the script is whole (`# flow complete`); at most
# RERECORD_ROUNDS (8) rounds, each saying how far it came, and a round that comes no further stops it.
#
# What two recordings of one flow never share (trace.mjs `same` compares them without it): the wall clock (`w`, frame
# moments), the ids a fresh local still.fail makes (workspace, station, sessions, messages), times in values, the
# run's mark. A replay reads none of them as such (messages at their moments after the one before; ids from the trace).
#
# Only on a machine at rest: a loaded one's app answers late and draws few frames, so its trace keeps timings no phone
# has (a first page waited for, a topic let go of and asked again, a slide drawn in four frames), which another
# rate's replay does not meet. Refused where the load (the last minute's, a core) is over RERECORD_MAX_LOAD (1.0),
# before and as each flow is recorded; RERECORD_FORCE=1 records all the same, for debugging the tool, never a trace to
# keep. Each trace says first where it was recorded ({"recorded":{host, load, cores, window, forced, warmed, round,
# dropped}}).
#
# Its invar holds AFK-surf/invar#925 (a held window's frames at a display's pace, a drive step asking its next frame):
# without it the app draws a frame a millisecond till its first page shows, a drive step whose input changes nothing (a
# wheel at a list's end) waits until something else asks for a frame, and a run's steps go by those.
#
# Its display is Xvfb's (llvmpipe): a pipeline's first use is compiled then, stalling that frame hundreds of
# milliseconds, so a slide's end can fall after the run's next step, which a replay's strict pass refuses. Each flow is
# run once first, not kept, to warm that cache (RERECORD_WARM, on by default; 0 skips it). Now and then it draws a frame
# on the CPU for a second or two all the same (its host's `HANG trigger=stall … by: present`; 2 runs of 20 of
# notice-looking, there after its back): a take with a present over RERECORD_MAX_STALL_MS (500; the first Home's is
# about 350 in every run) is dropped and taken again, at most RERECORD_STALL_TRIES (3) times, then refused; the trace's
# head says how many were dropped (`dropped`).
#
# Env: PIONC (default pionc on PATH, at pion/app/TOOLCHAIN); E2E_PORT, E2E_RELAY, E2E_WORK, E2E_STATION as
# e2e-local.sh's; E2E_KEEP=1 leaves the local still.fail up; KEEP_NEW=1 keeps a new trace its test fails over;
# RERECORD_NOBUILD=1 runs the app built before (out/pion-ui/linux-rerecord/stillfail), RERECORD_EXE=FILE that one.
# Recorded on a machine of its own (a sandbox at rest, not this one): RERECORD_DRIVES=DIR takes the scripts written
# here before (DIR/TRACE.drive, emitted by a run with RERECORD_EMIT_ONLY=1) and RERECORD_NOTEST=1 leaves the test to be
# run where it was built, so that machine needs no pionc, only the app, Node and Xvfb. What a run wrote stays in
# out/rerecord.XXXXXX (the scripts, each flow's log, a take its test failed over: TRACE.failed.trace, its exact repro).
set -u
AD="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# (the local still.fail's servers detach from e2e-local.sh, which ends: they are this run's children all the same, under
# it as their reaper (PR_SET_CHILD_SUBREAPER), so they are its while it runs and end with it, never left behind)
if [ -z "${RERECORD_REAPER:-}" ]; then
  exec env RERECORD_REAPER=1 python3 -c '
import ctypes, os, sys
ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0)
pid = os.fork()
if pid == 0:
    os.execvp("bash", ["bash"] + sys.argv[1:])
code = 1
while True:
    try:
        p, status = os.wait()
    except ChildProcessError:
        break
    if p == pid:
        code = os.waitstatus_to_exitcode(status)
        # (E2E_KEEP=1: what is left up stays up, not waited for)
        if os.environ.get("E2E_KEEP"):
            break
sys.exit(code if code >= 0 else 1)
' "$0" "$@"
fi
. "$AD/env.sh"
ROOT=$SF_SRC
cd "$A" || exit 1
die() { echo "rerecord: $*" >&2; exit 1; }
[ $# -gt 0 ] || die "which traces? (pion/app/scripts/rerecord.sh settings-device-pages …)"
PIONC=${PIONC:-pionc}
# (a machine that only records, RERECORD_DRIVES and RERECORD_NOTEST both given, needs no pionc)
[ -n "${RERECORD_DRIVES:-}" ] && [ -n "${RERECORD_NOTEST:-}" ] || command -v "$PIONC" > /dev/null ||
  die "no pionc (PIONC, or pionc on PATH at pion/app/TOOLCHAIN)"
command -v xvfb-run > /dev/null || [ -n "${RERECORD_EMIT_ONLY:-}" ] || die "no xvfb-run (apt-get install xvfb)"
FLOWS=$A/packages/sfreplay_flows
mkdir -p "$A/out" && TMP=$(mktemp -d "$A/out/rerecord.XXXXXX") || exit 1
ROUNDS=${RERECORD_ROUNDS:-8}

# ---------------------------------------------------------------- whether the machine is at rest

CORES=$(getconf _NPROCESSORS_ONLN)
load_now() { cut -d' ' -f1 /proc/loadavg; }
# at_rest: 0 when the last minute's load a core is at most RERECORD_MAX_LOAD; said either way
at_rest() {
  local l
  l=$(load_now)
  if awk -v l="$l" -v c="$CORES" -v m="${RERECORD_MAX_LOAD:-1.0}" 'BEGIN { exit !(l / c <= m) }'; then return 0; fi
  if [ "${RERECORD_FORCE:-}" = 1 ]; then
    echo "rerecord: load $l on $CORES cores, over ${RERECORD_MAX_LOAD:-1.0} a core: recorded all the same (RERECORD_FORCE=1), a trace not to keep" >&2
    return 0
  fi
  die "load $l on $CORES cores, over ${RERECORD_MAX_LOAD:-1.0} a core: a run here is slower than a phone's, its trace would keep timings no device has; record on a machine at rest (RERECORD_FORCE=1 only to debug the tool)"
}
recorded() {
  printf '{"host":"linux","load":%s,"cores":%s,"forced":%s,"warmed":%s,"round":%s,"dropped":%s}' "$(load_now)" "$CORES" \
    "$([ "${RERECORD_FORCE:-}" = 1 ] && echo true || echo false)" "$([ "${RERECORD_WARM:-1}" = 1 ] && echo true || echo false)" \
    "${RECORD_ROUND:-1}" "${RERECORD_DROPPED:-0}"
}
[ -n "${RERECORD_EMIT_ONLY:-}" ] || at_rest

# ---------------------------------------------------------------- what each trace's test is

# test_of TRACE: its test's file and name (the first `test "…"` of the file that starts the flow at that trace)
test_file() { grep -l "sfreplay::trace(\"$1\")" "$FLOWS"/src/*_test.pion 2> /dev/null | head -1; }
test_name() { sed -n 's/^test "\([^"]*\)".*/\1/p' "$1" | head -1; }
tag=""
for t in "$@"; do
  f=$(test_file "$t")
  [ -n "$f" ] || die "no test in packages/sfreplay_flows starts at sfreplay::trace(\"$t\")"
  [ -f "e2e/traces/$t.trace" ] || die "no e2e/traces/$t.trace"
  head -c 4000 "e2e/traces/$t.trace" | grep -q '"settings":{[^}]*"platform":0' &&
    die "$t was made on a Mac's window (its settings' platform 0): record it on a Mac"
  # (its mark: the six digits the test's words and its trace share most; a test with none looks for none)
  m=$(node "$AD/trace.mjs" mark "$f" "e2e/traces/$t.trace")
  [ -z "$m" ] || [ -z "$tag" ] || [ "$tag" = "$m" ] || die "$t was recorded with the mark $m, the others $tag: record them apart"
  [ -n "$m" ] && tag=$m
done
[ -n "$tag" ] || tag=$(date -u +%H%M%S)
export TAG=$tag

# emit TRACE: its test's steps written to $TMP/TRACE.drive; 0 when the script is whole
emit() {
  local t=$1 f name
  f=$(test_file "$t"); name=$(test_name "$f")
  rm -f "$TMP/$t.drive"
  FLOW_EMIT="$TMP/$t.drive" "$PIONC" test --release --filter "$name" "$FLOWS" > "$TMP/$t.emit.log" 2>&1
  [ -s "$TMP/$t.drive" ] || { tail -20 "$TMP/$t.emit.log" >&2; die "$f wrote no script ($TMP/$t.emit.log)"; }
  [ "$(tail -n 1 "$TMP/$t.drive")" = "# flow complete" ]
}
steps_of() { grep -cv '^#\|^timeout \|^answered \|^wait ' "$1"; }

# (the scripts alone, for a machine of its own to record (RERECORD_DRIVES there): each whole over its old trace, or
# its rounds need recording where it is built)
if [ -n "${RERECORD_EMIT_ONLY:-}" ]; then
  for t in "$@"; do
    emit "$t" || die "$t: its test stopped over its old trace ($TMP/$t.emit.log): its script needs rounds of recording"
    # (with RERECORD_DRIVES: whether the script the trace there was recorded by is the one its test writes over it)
    if [ -n "${RERECORD_DRIVES:-}" ] && [ -f "$RERECORD_DRIVES/$t.drive" ]; then
      if cmp -s "$RERECORD_DRIVES/$t.drive" "$TMP/$t.drive"; then
        echo "rerecord: $t: its test writes the script its trace was recorded by: done"
      else
        echo "rerecord: $t: its test writes another script over its trace: record it again by $TMP/$t.drive"
        diff "$RERECORD_DRIVES/$t.drive" "$TMP/$t.drive" | head -20
      fi
    fi
  done
  echo "rerecord: the scripts written, nothing recorded (RERECORD_EMIT_ONLY): $TMP"
  exit 0
fi

# ---------------------------------------------------------------- the app and the local still.fail

if [ -z "${RERECORD_NOBUILD:-}${RERECORD_EXE:-}" ]; then
  echo "rerecord: building the recording app (scripts/linux.sh, STILLFAIL_RERECORD=1)"
  STILLFAIL_RERECORD=1 bash "$AD/linux.sh" build > "$TMP/build.log" 2>&1 || { tail -30 "$TMP/build.log"; die "the app did not build"; }
fi
EXE=${RERECORD_EXE:-$A/out/pion-ui/linux-rerecord/stillfail}
[ -x "$EXE" ] || die "no $EXE (scripts/linux.sh build, STILLFAIL_RERECORD=1)"

export E2E_WORK="${E2E_WORK:-$(cd "$ROOT/.." && pwd)/e2e-local}"
export E2E_STATION="${E2E_STATION:-/tmp/mbui-e2e-$(id -u)}"
down() { [ -n "${E2E_KEEP:-}" ] || bash "$ROOT/scripts/e2e-local.sh" down > /dev/null 2>&1; }
# (everything up is this script's while it runs, and down as it ends, however it ends)
trap down EXIT
bash "$ROOT/scripts/e2e-local.sh" down > /dev/null 2>&1
bash "$ROOT/scripts/e2e-local.sh" up > "$TMP/up.log" 2>&1 || { tail -30 "$TMP/up.log"; die "the local still.fail did not come up"; }
. "$E2E_WORK/run/e2e-env.sh"
FILES=$E2E_WORK/files
mkdir -p "$FILES" && node "$AD/trace.mjs" files "$FILES" || die "the files the runs attach were not written"
bash "$ROOT/scripts/e2e-local.sh" drive-seed "$TAG" > /dev/null || die "no drive folder"
SVC=$((E2E_PORT + 7))
MAX_BYTES=${MAX_BYTES:-$(node "$AD/trace.mjs" maxbytes $(for t in "$@"; do echo "e2e/traces/$t.trace"; done))}
export MAX_BYTES

step_line() { node -e 'console.log("CORETRACE " + JSON.stringify({ step: process.argv[1] }))' "$1"; }

# run_flow NAME SCRIPT: the script run in the app over the core's data so far ($CORE); its log $TMP/NAME.log
run_flow() {
  local name=$1 log=$TMP/$1.log script=$TMP/$1.run.drive out=$TMP/$1 n=0 line
  sed "s/{T}/$TAG/g; s/{SVC}/$SVC/g; s|{FILES}|$FILES|g; s|{LOG}|$log|g" "$2" > "$script"
  rm -rf "$out" && mkdir -p "$out/done" "$out/downloads"
  : > "$log"
  local extra
  extra=$(sed -n 's/^#env //p' "$script" | tr '\n' ' ')
  # (what the runner does before the app starts, each said on the trace where it happened)
  sed -n 's/^#before //p' "$script" | while IFS= read -r words; do
    step_line "$words" >> "$log"
    # shellcheck disable=SC2086 # the words as the flow wrote them
    bash "$ROOT/scripts/e2e-local.sh" $words < /dev/null >> "$log" 2>&1
  done
  # (a phone's window unless the flow says otherwise; no machine's name or locale, UTC: what the app tells the core
  # the same wherever it is recorded)
  # shellcheck disable=SC2086 # extra: the flow's own K=V words
  env TZ=UTC MBUI_WIN=390x844 MBUI_DEVICE_NAME= MBUI_LOCALE=zh-CN LANG=C.UTF-8 $extra MBUI_ISOLATED_STATION=1 \
    MBUI_CLOUD="$MBUI_CLOUD" MBUI_CORE_ACCOUNT_B64="$ACCOUNT" MBUI_CORE_DATA="$CORE" MBUI_KEYS_IN_FILES=1 \
    MBUI_SHOT_DIR="$out" MBUI_DONE_DIR="$out/done" MBUI_DRIVE_B64="$(base64 < "$script" | tr -d '\n')" \
    MBUI_PICK_FILES="$FILES/e2e-photo.jpg|$FILES/e2e-data.bin" MBUI_CALL_LOG=1 MBUI_MOTION_LOG=1 \
    MBUI_DOWNLOADS_DIR="$out/downloads" MBUI_CORE_TRACE=1 MBUI_CORE_TRACE_BYTES="$MAX_BYTES" MBUI_TEXT_RECORD=1 \
    LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe \
    xvfb-run -a -s "-screen 0 1600x1000x24 -nolisten tcp" timeout "${E2E_FLOW_TIMEOUT:-300}" "$EXE" < /dev/null 2>&1 | {
    while IFS= read -r line; do
      printf '%s\n' "$line" >> "$log"
      case "$line" in
        # (done beside the run, then said done to the app: the n-th do's file)
        "DRIVE LOG do: "*)
          words=${line#DRIVE LOG do: }; n=$((n + 1)); step_line "$words" >> "$log"
          (
            set -- $words
            if bash "$ROOT/scripts/e2e-local.sh" "$@" < /dev/null > "$out/do-$n.out" 2>&1; then
              said=ok; found=$(grep '^SAY ' "$out/do-$n.out" | tail -1 | cut -c5-); [ -z "$found" ] || said="ok $found"
            else said="scripts/e2e-local.sh $* failed"; fi
            cat "$out/do-$n.out" >> "$log"
            printf '%s\n' "$said" > "$out/done/.$n-$1" && mv "$out/done/.$n-$1" "$out/done/$n-$1"
          ) &
          ;;
      esac
    done
    # (what the flow set going beside it ended before its log is read: its own, never anything else this shell runs)
    wait
  }
  bash "$ROOT/scripts/e2e-local.sh" thaw > /dev/null 2>&1
  grep -aq '^DRIVE PASS' "$log"
}

# record TRACES…: one run of the app's core (sign-in first, then each trace's flows before it, then it), each trace
# made again from its flow's log; what failed said
record() {
  CORE=$E2E_WORK/core-rerecord
  rm -rf "$CORE" && mkdir -p "$CORE"
  # (the mock account, fresh: a refresh token goes once)
  ACCOUNT=$(curl -sf "$MBUI_CLOUD/__dev/account?user=alice" | base64 | tr -d '\n')
  [ -n "$ACCOUNT" ] || die "the local cloud gave no account"
  run_flow 00-signin e2e/flows/01-signin.drive || { grep -a 'DRIVE FAIL' "$TMP/00-signin.log" | head -3; die "the sign-in did not pass ($TMP/00-signin.log)"; }
  local t b
  for t in "$@"; do
    for b in $(sed -n 's|^// before it: ||p' "$(test_file "$t")"); do
      [ -f "e2e/flows/$b.drive" ] || die "$t runs $b before it: no e2e/flows/$b.drive"
      run_flow "$t.before-$b" "e2e/flows/$b.drive" || { grep -a 'DRIVE FAIL' "$TMP/$t.before-$b.log" | head -3; die "$b (before $t) did not pass"; }
    done
    at_rest
    RERECORD_DROPPED=$(cat "$TMP/$t.dropped" 2> /dev/null || echo 0)
    export RERECORD_RECORDED
    RERECORD_RECORDED=$(recorded)
    if ! run_flow "$t" "$TMP/$t.drive"; then
      echo "rerecord: $t: its run failed ($TMP/$t.log):"; grep -a 'DRIVE FAIL' "$TMP/$t.log" | head -3 | cut -c1-300
      return 1
    fi
    [ -z "${WARMING:-}" ] || continue
    # (a frame whose present held the app a software renderer's second or two: the take dropped, per-flow counter and
    # preserved log so batch runs keep each flow's dropped count and rejected logs apart)
    if ! node "$AD/trace.mjs" stalls "$TMP/$t.log" "${RERECORD_MAX_STALL_MS:-500}" > "$TMP/$t.stalls" 2>&1; then
      local d seq
      d=$(( $(cat "$TMP/$t.dropped" 2> /dev/null || echo 0) + 1 ))
      seq=$(( $(cat "$TMP/$t.drop_seq" 2> /dev/null || echo 0) + 1 ))
      printf '%s\n' "$d" > "$TMP/$t.dropped"
      printf '%s\n' "$seq" > "$TMP/$t.drop_seq"
      cp "$TMP/$t.log" "$TMP/$t.drop-$seq.log"
      cp "$TMP/$t.stalls" "$TMP/$t.drop-$seq.stalls"
      echo "rerecord: $t: take #$d dropped (log #$seq), over ${RERECORD_MAX_STALL_MS:-500} ms in one frame's present ($TMP/$t.drop-$seq.log):"
      sed 's/^/  /' "$TMP/$t.stalls"
      return 3
    fi
    [ -f "$TMP/$t.old.trace" ] || cp "e2e/traces/$t.trace" "$TMP/$t.old.trace"
    rm -f "$TMP/$t.made"
    node "$AD/trace.mjs" make "$TMP/$t.log" "$t" || { cp "$TMP/$t.old.trace" "e2e/traces/$t.trace"; return 1; }
    : > "$TMP/$t.made"
  done
}

# anew: the local still.fail made again, as the run before left nothing of its own
anew() {
  bash "$ROOT/scripts/e2e-local.sh" down > /dev/null 2>&1
  bash "$ROOT/scripts/e2e-local.sh" up > "$TMP/up-again.log" 2>&1 || { tail -30 "$TMP/up-again.log"; die "the local still.fail did not come up again"; }
  . "$E2E_WORK/run/e2e-env.sh"
  bash "$ROOT/scripts/e2e-local.sh" drive-seed "$TAG" > /dev/null || die "no drive folder"
}

# take TRACES…: record, a take with a present stall (record's 3) dropped and taken again, at most RERECORD_STALL_TRIES
# (3) batch restarts, then refused; each trace's own drop count is recorded in its trace head (`dropped`)
take() {
  local rc tries=0 t
  for t in "$@"; do printf '0\n' > "$TMP/$t.dropped"; done
  while :; do
    record "$@"; rc=$?
    [ "$rc" = 3 ] || return "$rc"
    tries=$((tries + 1))
    [ "$tries" -le "${RERECORD_STALL_TRIES:-3}" ] ||
      die "$tries takes in a row dropped for a present stall: this machine's renderer is not fit to record on"
    anew
  done
}

# ---------------------------------------------------------------- the rounds

code=0
for t in "$@"; do
  echo "rerecord: $t ← $(test_file "$t") ($(test_name "$(test_file "$t")")), mark $TAG"
  last=-1 round=1
  if [ -n "${RERECORD_DRIVES:-}" ]; then
    cp "$RERECORD_DRIVES/$t.drive" "$TMP/$t.drive" || die "no $RERECORD_DRIVES/$t.drive"
    [ "$(tail -n 1 "$TMP/$t.drive")" = "# flow complete" ] || die "$RERECORD_DRIVES/$t.drive is not whole"
  fi
  until [ -n "${RERECORD_DRIVES:-}" ] || emit "$t"; do
    got=$(steps_of "$TMP/$t.drive")
    echo "rerecord: $t round $round: its test stopped over the trace after $got steps, at: $(grep -v '^#' "$TMP/$t.drive" | tail -1)"
    [ "$got" -gt "$last" ] || { cp "$TMP/$t.old.trace" "e2e/traces/$t.trace" 2> /dev/null; die "$t comes no further than step $got ($(grep -v '^#' "$TMP/$t.drive" | tail -1)): see $TMP/$t.emit.log"; }
    [ "$round" -lt "$ROUNDS" ] || die "$t not whole after $ROUNDS rounds"
    take "$t" || die "$t: recording its part failed"
    last=$got round=$((round + 1))
  done
  echo "rerecord: $t: its script is whole ($(steps_of "$TMP/$t.drive") steps, round $round)"
done
# (the run once beside, kept by nothing: a software renderer compiles each pipeline as a page first draws it, hundreds
# of milliseconds to seconds of one frame, which its disk cache keeps for the next process; then the local still.fail
# made anew and the run again, recorded, drawn as a device draws a page it has drawn before. RERECORD_WARM=0: not)
if [ "${RERECORD_WARM:-1}" = 1 ]; then
  echo "rerecord: the run once first, not kept (RERECORD_WARM)"
  WARMING=1 record "$@" || die "the run before the recording failed"
  anew
fi
take "$@" || code=1
# (the test's steps as it writes them over the trace just made: where they are not the ones recorded by (a wait for a
# page sliding in that the old trace's run never slid), the trace is recorded again by them, till they are the same)
if [ -z "${RERECORD_DRIVES:-}" ]; then
  for _ in $(seq "$ROUNDS"); do
    again=""
    for t in "$@"; do
      [ -f "$TMP/$t.made" ] || continue
      cp "$TMP/$t.drive" "$TMP/$t.recorded.drive"
      emit "$t" || die "$t: its test stopped over its new trace ($TMP/$t.emit.log)"
      cmp -s "$TMP/$t.recorded.drive" "$TMP/$t.drive" || { again=1; echo "rerecord: $t: its test writes another script over its new trace: recorded again"; diff "$TMP/$t.recorded.drive" "$TMP/$t.drive" | head -10; }
    done
    [ -n "$again" ] || break
    RECORD_ROUND=$((${RECORD_ROUND:-1} + 1))
    # (a third take: the steps the test writes keep changing with the take's timing, which is said, not hidden)
    [ "$RECORD_ROUND" -le 2 ] || echo "rerecord: WARNING: take $RECORD_ROUND: the test's steps over the trace change with each take's timing (above)" >&2
    anew
    take "$@" || { code=1; break; }
  done
fi
for t in "$@"; do
  [ -f "$TMP/$t.made" ] || { echo "rerecord: $t: not recorded, its trace kept as it was"; continue; }
  node "$AD/trace.mjs" diff "$TMP/$t.old.trace" "e2e/traces/$t.trace" | sed "s|^|  $t: |"
  [ -z "${RERECORD_NOTEST:-}" ] || { echo "rerecord: $t: recorded (RERECORD_NOTEST: its test not run here)"; continue; }
  f=$(test_file "$t"); name=$(test_name "$f")
  if "$PIONC" test --release --filter "$name" "$FLOWS" > "$TMP/$t.after.log" 2>&1; then
    echo "rerecord: $t: its test passes over the new trace"
  else
    code=1
    cp "e2e/traces/$t.trace" "$TMP/$t.failed.trace"
    echo "rerecord: $t: its test fails over the new trace ($TMP/$t.after.log); the take kept: $TMP/$t.failed.trace"
    grep -a 'flow \|FAILED\|failed' "$TMP/$t.after.log" | head -5 | cut -c1-400
    [ -n "${KEEP_NEW:-}" ] || cp "$TMP/$t.old.trace" "e2e/traces/$t.trace"
  fi
done
exit $code
