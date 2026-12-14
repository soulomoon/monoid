#!/usr/bin/env bash
# Tier 3: Real-device Android end-to-end fluency scorecard (`S1` Home 120Hz 10 swipes,
# `S2` Chat 120Hz 10 swipes, `S3` cold IME open).
#
# Safety & fidelity guarantees:
#   - Refuses Display 0 (`--display <id>` must be a non-zero virtual display id).
#   - Verifies `dumpsys power` reports `mWakefulness=Awake` before driving input.
#   - Queries real screen refresh rate (`display_hz`) via `dumpsys display` /
#     `SurfaceFlinger` vsync period and rejects mismatches against `--require-hz`
#     (default 120; prints `INVALID_HZ` and exits non-zero; pass `0` to disable).
#   - With `--apk <path>`, installs via `pm install -r` WITHOUT `cmd package compile`,
#     preserving real cold `install-dm` dexopt and first-launch shader compilation.
#   - Collects `dumpsys package` dexopt status/reason, `dumpsys gfxinfo` percentiles &
#     jank %, `logcat` `HANG` + `surface_part`, and Cloud Trace parity fields
#     (`moved_laid_over_8`, `moved_laid_frames`, `moved_laid_source`).
#
# Usage:
#   bash pion/app/scripts/bench-android.sh --display <id> [--device <serial>]
#     [--require-hz <hz>] [--apk <path.apk> | --no-install] [--package <pkg>]
#     [--out <scorecard.json>] [--compare <baseline.json>] [--json]
set -euo pipefail

ADB="${ADB:-adb}"
DEVICE=""
DISPLAY_ID=""
REQUIRE_HZ="120"
APK_PATH=""
NO_INSTALL=0
PACKAGE="fail.still.app"
ACTIVITY=".MainActivity"
OUT_FILE=""
COMPARE_FILE=""
WANT_JSON=0
SWIPE_WAIT_SEC="${BENCH_ANDROID_SWIPE_WAIT_SEC:-0.35}"
SETTLE_SEC="${BENCH_ANDROID_SETTLE_SEC:-1.0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --device|-s)
      DEVICE="$2"
      shift 2
      ;;
    --display|-d)
      DISPLAY_ID="$2"
      shift 2
      ;;
    --require-hz)
      REQUIRE_HZ="$2"
      shift 2
      ;;
    --require-hz=*)
      REQUIRE_HZ="${1#--require-hz=}"
      shift
      ;;
    --apk)
      APK_PATH="$2"
      shift 2
      ;;
    --no-install)
      NO_INSTALL=1
      shift
      ;;
    --package)
      PACKAGE="$2"
      shift 2
      ;;
    --activity)
      ACTIVITY="$2"
      shift 2
      ;;
    --out)
      OUT_FILE="$2"
      shift 2
      ;;
    --compare)
      COMPARE_FILE="$2"
      shift 2
      ;;
    --json)
      WANT_JSON=1
      shift
      ;;
    --help|-h)
      sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "bench-android.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$DISPLAY_ID" ]; then
  echo "bench-android.sh: --display <id> is required (must be a non-zero virtual display)" >&2
  exit 2
fi
case "$DISPLAY_ID" in
  *[!0-9]*|0)
    echo "bench-android.sh: refusing --display '$DISPLAY_ID' (must be positive integer > 0; never touch Display 0)" >&2
    exit 2
    ;;
esac

if [ -n "$APK_PATH" ] && [ "$NO_INSTALL" -eq 1 ]; then
  echo "bench-android.sh: --apk and --no-install are mutually exclusive" >&2
  exit 2
fi

ADB_CMD=("$ADB")
if [ -n "$DEVICE" ]; then
  ADB_CMD+=("-s" "$DEVICE")
fi

adb_shell() {
  "${ADB_CMD[@]}" shell "$@"
}

# 1. Verify wakefulness (must be Awake so virtual display renders at full refresh)
POWER_OUT="$(adb_shell dumpsys power)"
if ! printf '%s\n' "$POWER_OUT" | grep -q 'mWakefulness=Awake'; then
  echo "bench-android.sh: device is not Awake (mWakefulness=Awake not found in dumpsys power)" >&2
  exit 1
fi

# 2. Verify target virtual display exists and probe real refresh rate (Hz)
DISPLAY_OUT="$(adb_shell dumpsys display)"

SF_OUT="$(adb_shell dumpsys SurfaceFlinger --vsync 2>/dev/null || adb_shell dumpsys SurfaceFlinger 2>/dev/null || true)"
TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

printf '%s\n' "$DISPLAY_OUT" > "$TMP_DIR/display.dump"
printf '%s\n' "$SF_OUT" > "$TMP_DIR/sf.dump"

# (the heredoc outside $( ), which macOS's bash 3.2 cannot parse: check-shell-syntax.py)
python3 - "$TMP_DIR/display.dump" "$TMP_DIR/sf.dump" "$DISPLAY_ID" "$REQUIRE_HZ" << 'PY' > "$TMP_DIR/hz.out"
import re, sys

disp_txt = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read()
sf_txt = open(sys.argv[2], "r", encoding="utf-8", errors="replace").read()
display_id = sys.argv[3]
require_hz = float(sys.argv[4])

if not re.search(
    rf"(?:displayId[= ]+{re.escape(display_id)}\b|DisplayDeviceInfo.*displayId[= ]*{re.escape(display_id)}\b|mDisplayId={re.escape(display_id)}\b)",
    disp_txt,
):
    sys.stderr.write(f"bench-android.sh: display {display_id} not found in dumpsys display\n")
    sys.exit(1)

hz = 0.0
# First look near the target displayId block in `dumpsys display`
m_block = re.search(
    rf"(?:displayId[= ]+{re.escape(display_id)}\b|mDisplayId={re.escape(display_id)}\b).{{0,1200}}",
    disp_txt,
    re.S,
)
scopes = [m_block.group(0)] if m_block else []
scopes.append(disp_txt)
scopes.append(sf_txt)

patterns = [
    r"renderFrameRate\s*[=:]?\s*([0-9]+(?:\.[0-9]+)?)",
    r"\bfps\s*=\s*([0-9]+(?:\.[0-9]+)?)",
    r"refreshRate\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)",
    r"([0-9]+(?:\.[0-9]+)?)\s*fps\b",
    r"refresh-rate\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)\s*Hz",
]
for scope in scopes:
    for pat in patterns:
        m = re.search(pat, scope, re.I)
        if m:
            val = float(m.group(1))
            if 10.0 <= val <= 360.0:
                hz = val
                break
    if hz > 0.0:
        break

# Fallback: SurfaceFlinger vsync period in nanoseconds
if hz <= 0.0:
    m_ns = re.search(r"(?:vsyncPeriod|period)\s*[=:]\s*([0-9]+)\s*(?:ns)?", sf_txt, re.I)
    if m_ns:
        ns = float(m_ns.group(1))
        if ns > 1_000_000.0:
            hz = 1e9 / ns

if require_hz > 0.0 and (hz <= 0.0 or abs(hz - require_hz) > 2.0):
    sys.stderr.write(
        f"bench-android.sh: INVALID_HZ: display {display_id} measured {hz:.2f} Hz, required {require_hz:.2f} Hz "
        f"(pass --require-hz 0 to bypass)\n"
    )
    sys.exit(1)

print(f"{hz:.2f}")
PY
DISPLAY_HZ="$(cat "$TMP_DIR/hz.out")"

# 3. Optional cold APK install via `pm install -r` (never run `cmd package compile`)
INSTALLED_MODE="existing"
if [ -n "$APK_PATH" ]; then
  if [ ! -f "$APK_PATH" ]; then
    echo "bench-android.sh: APK not found: $APK_PATH" >&2
    exit 2
  fi
  REMOTE_APK="/data/local/tmp/sfbench-$$.apk"
  "${ADB_CMD[@]}" push "$APK_PATH" "$REMOTE_APK" >/dev/null
  adb_shell pm install -r "$REMOTE_APK" >/dev/null
  adb_shell rm -f "$REMOTE_APK" >/dev/null || true
  INSTALLED_MODE="cold_pm_install_r"
fi

# 4. Inspect dexopt status & reason from `dumpsys package`
PKG_DUMP="$(adb_shell dumpsys package "$PACKAGE")"

# 5. Launch app on the target virtual display
adb_shell am force-stop "$PACKAGE" >/dev/null 2>&1 || true
adb_shell am start -W --display "$DISPLAY_ID" -n "${PACKAGE}/${ACTIVITY}" >/dev/null
sleep "$SETTLE_SEC"

run_android_scenario() {
  local sname="$1"
  local kind="$2"
  adb_shell dumpsys gfxinfo "$PACKAGE" reset >/dev/null 2>&1 || true
  adb_shell logcat -c >/dev/null 2>&1 || true

  if [ "$kind" = "home_scroll" ]; then
    local i=1
    while [ "$i" -le 10 ]; do
      adb_shell input -d "$DISPLAY_ID" swipe 540 1900 540 500 90 >/dev/null
      sleep "$SWIPE_WAIT_SEC"
      i=$((i + 1))
    done
  elif [ "$kind" = "chat_scroll" ]; then
    adb_shell input -d "$DISPLAY_ID" tap 540 600 >/dev/null
    sleep "$SETTLE_SEC"
    adb_shell dumpsys gfxinfo "$PACKAGE" reset >/dev/null 2>&1 || true
    adb_shell logcat -c >/dev/null 2>&1 || true
    local i=1
    while [ "$i" -le 10 ]; do
      adb_shell input -d "$DISPLAY_ID" swipe 540 600 540 1900 90 >/dev/null
      sleep "$SWIPE_WAIT_SEC"
      i=$((i + 1))
    done
  elif [ "$kind" = "ime_open" ]; then
    adb_shell input -d "$DISPLAY_ID" tap 540 2250 >/dev/null
    sleep "$SETTLE_SEC"
    adb_shell input -d "$DISPLAY_ID" keyevent 4 >/dev/null
    sleep "$SETTLE_SEC"
  fi

  adb_shell dumpsys gfxinfo "$PACKAGE" > "$TMP_DIR/${sname}.gfxinfo"
  adb_shell logcat -d > "$TMP_DIR/${sname}.logcat"
}

run_android_scenario "S1_android_home_scroll" "home_scroll"
run_android_scenario "S2_android_chat_scroll" "chat_scroll"
run_android_scenario "S3_android_ime_open" "ime_open"

printf '%s\n' "$PKG_DUMP" > "$TMP_DIR/package.dump"

RESULT_JSON="$TMP_DIR/scorecard.json"
python3 - "$TMP_DIR" "$PACKAGE" "$DISPLAY_ID" "$DISPLAY_HZ" "$REQUIRE_HZ" "$INSTALLED_MODE" "$RESULT_JSON" "$COMPARE_FILE" "$WANT_JSON" << 'PY'
import json, os, re, sys

tmp_dir, package, display_id_s, display_hz_s, require_hz_s, install_mode, out_json, compare_file, want_json_s = sys.argv[1:10]
display_id = int(display_id_s)
display_hz = float(display_hz_s)
require_hz = float(require_hz_s)
want_json = want_json_s == "1"

pkg_txt = open(os.path.join(tmp_dir, "package.dump"), "r", encoding="utf-8", errors="replace").read()
dex_status = "unknown"
dex_reason = "unknown"
m_dex = re.search(r"status=([a-zA-Z0-9_-]+)\]\s*\[reason=([a-zA-Z0-9_-]+)", pkg_txt)
if m_dex:
    dex_status, dex_reason = m_dex.group(1), m_dex.group(2)
else:
    m_st = re.search(r"status=([a-zA-Z0-9_-]+)", pkg_txt)
    m_rs = re.search(r"reason=([a-zA-Z0-9_-]+)", pkg_txt)
    if m_st:
        dex_status = m_st.group(1)
    if m_rs:
        dex_reason = m_rs.group(1)

display_mode = "virtual_display" if display_id > 0 else "main_display"
if install_mode == "cold_pm_install_r" or dex_reason == "install-dm":
    dexopt_profile = "cold_install_dm"
elif dex_status == "speed" or dex_reason == "cmdline":
    dexopt_profile = "manual_speed_aot"
else:
    dexopt_profile = f"existing_{dex_status}"

def parse_gfxinfo(path):
    txt = open(path, "r", encoding="utf-8", errors="replace").read()
    def rx_int(pat, default=0):
        m = re.search(pat, txt)
        return int(m.group(1)) if m else default
    def rx_float(pat, default=0.0):
        m = re.search(pat, txt)
        return float(m.group(1)) if m else default
    total = rx_int(r"Total frames rendered:\s*(\d+)")
    janky = rx_int(r"Janky frames:\s*(\d+)")
    janky_pct = rx_float(r"Janky frames:\s*\d+\s*\(([0-9.]+)%\)")
    if janky_pct == 0.0 and total > 0 and janky > 0:
        janky_pct = round(janky * 100.0 / total, 2)
    return {
        "total_frames": total,
        "janky_frames": janky,
        "janky_pct": janky_pct,
        "p50_ms": rx_float(r"50th percentile:\s*([0-9.]+)ms"),
        "p90_ms": rx_float(r"90th percentile:\s*([0-9.]+)ms"),
        "p95_ms": rx_float(r"95th percentile:\s*([0-9.]+)ms"),
        "p99_ms": rx_float(r"99th percentile:\s*([0-9.]+)ms"),
    }

def parse_logcat(path):
    txt = open(path, "r", encoding="utf-8", errors="replace").read()
    hangs = len(re.findall(r"\bHANG\b", txt))
    sp_lines = [ln for ln in txt.splitlines() if "surface_part" in ln]
    sp_ms = []
    for ln in sp_lines:
        m = re.search(r"surface_part[^0-9]*([0-9]+(?:\.[0-9]+)?)\s*ms", ln)
        if m:
            sp_ms.append(float(m.group(1)))
    m_over8 = re.findall(r"moved_laid_over_8[=:](\d+)", txt)
    m_frames = re.findall(r"moved_laid_frames[=:](\d+)", txt)
    moved_laid_over_8 = sum(int(x) for x in m_over8) if m_over8 else None
    moved_laid_frames = sum(int(x) for x in m_frames) if m_frames else None
    return {
        "hang_count": hangs,
        "surface_part_count": len(sp_lines),
        "surface_part_max_ms": round(max(sp_ms), 2) if sp_ms else 0.0,
        "moved_laid_over_8": moved_laid_over_8,
        "moved_laid_frames": moved_laid_frames,
        "moved_laid_source": "logcat HANG",
    }

scenarios = []
for sname in ("S1_android_home_scroll", "S2_android_chat_scroll", "S3_android_ime_open"):
    gfx = parse_gfxinfo(os.path.join(tmp_dir, f"{sname}.gfxinfo"))
    lc = parse_logcat(os.path.join(tmp_dir, f"{sname}.logcat"))
    entry = {"name": sname}
    entry.update(gfx)
    entry.update(lc)
    scenarios.append(entry)

payload = {
    "schema": "monoid-bench-android-v1",
    "package": package,
    "display_id": display_id,
    "display_mode": display_mode,
    "display_hz": display_hz,
    "require_hz": require_hz,
    "hz_valid": True,
    "install_mode": install_mode,
    "dexopt_profile": dexopt_profile,
    "dexopt": {
        "status": dex_status,
        "reason": dex_reason,
    },
    "scenarios": scenarios,
}

with open(out_json, "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2, ensure_ascii=False)

if want_json:
    print(json.dumps(payload, indent=2, ensure_ascii=False))
else:
    print(
        f"## monoid-bench Android ({package}, display={display_id} [{display_mode}], "
        f"hz={display_hz:.1f}Hz, dexopt_profile={dexopt_profile} [{dex_status}/{dex_reason}])"
    )
    print("| Scenario | Frames | Janky | Jank% | P50 ms | P90 ms | P95 ms | P99 ms | HANG | moved_laid_over_8 / frames (logcat HANG) | surface_part (cnt / max ms) |")
    print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for s in scenarios:
        ml_o8 = "null" if s["moved_laid_over_8"] is None else str(s["moved_laid_over_8"])
        ml_fr = "null" if s["moved_laid_frames"] is None else str(s["moved_laid_frames"])
        print(
            f"| {s['name']} | {s['total_frames']} | {s['janky_frames']} | {s['janky_pct']:.2f}% | "
            f"{s['p50_ms']:.2f} | {s['p90_ms']:.2f} | {s['p95_ms']:.2f} | {s['p99_ms']:.2f} | "
            f"{s['hang_count']} | {ml_o8} / {ml_fr} | {s['surface_part_count']} / {s['surface_part_max_ms']:.2f} |"
        )

if compare_file:
    base = json.load(open(compare_file, "r", encoding="utf-8"))
    bmap = {s["name"]: s for s in base.get("scenarios", [])}
    out_stream = sys.stderr if want_json else sys.stdout
    def fd(a, b, unit=""):
        d = b - a
        pct = "n/a" if a == 0 and d != 0 else ("0.0%" if a == 0 else f"{(d / a) * 100.0:+.1f}%")
        return f"{a:.2f}{unit} -> {b:.2f}{unit} ({d:+.2f}, {pct})"
    print("\n### Android Baseline Diff", file=out_stream)
    print("| Scenario | Jank% | P50 ms | P95 ms | P99 ms | HANG |", file=out_stream)
    print("|---|---|---|---|---|---|", file=out_stream)
    for s in scenarios:
        if s["name"] not in bmap:
            continue
        b = bmap[s["name"]]
        print(
            f"| {s['name']} | {fd(b['janky_pct'], s['janky_pct'], '%')} | "
            f"{fd(b['p50_ms'], s['p50_ms'], 'ms')} | "
            f"{fd(b['p95_ms'], s['p95_ms'], 'ms')} | "
            f"{fd(b['p99_ms'], s['p99_ms'], 'ms')} | "
            f"{b['hang_count']} -> {s['hang_count']} ({s['hang_count'] - b['hang_count']:+d}) |",
            file=out_stream,
        )
PY

if [ -n "$OUT_FILE" ]; then
  mkdir -p "$(dirname "$OUT_FILE")"
  cp "$RESULT_JSON" "$OUT_FILE"
fi
