#!/usr/bin/env bash
# Build and run the three-tier `monoid-bench` fluency benchmark suite (`pion/app/packages/sfbench`).
#
# Usage:
#   bash pion/app/scripts/bench.sh [--mode=fake|native|gpu] [--ci-gate] [--filter <substr>]
#                                  [--json] [--dump-fbuf <dir>] [--replay-fbuf <dir>] [--runs <n>]
#                                  [--out <file.json>] [--compare <baseline.json>] [--build-only]
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
APP_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
BUILD_MODE="${BUILD_MODE:---release}"
BIN="${SFBENCH_BIN:-$APP_DIR/out/sfbench}"

find_pionc() {
  if [ -n "${PIONC:-}" ]; then
    printf '%s\n' "$PIONC"
    return 0
  fi
  if [ -f "$APP_DIR/TOOLCHAIN" ]; then
    local tc
    tc="$(tr -d '\r\n' < "$APP_DIR/TOOLCHAIN")"
    if [ -x "$HOME/.cache/pion-tc-$tc/bin/pionc" ]; then
      printf '%s\n' "$HOME/.cache/pion-tc-$tc/bin/pionc"
      return 0
    fi
  fi
  if command -v pionc >/dev/null 2>&1; then
    command -v pionc
    return 0
  fi
  if [ -x "$HOME/.pion/bin/pionc" ]; then
    printf '%s\n' "$HOME/.pion/bin/pionc"
    return 0
  fi
  echo "bench.sh: pionc not found (set PIONC)" >&2
  exit 1
}

BUILD_ONLY=0
WANT_JSON=0
OUT_FILE=""
COMPARE_FILE=""
PASS_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    --json)
      WANT_JSON=1
      shift
      ;;
    --out)
      OUT_FILE="$2"
      shift 2
      ;;
    --out=*)
      OUT_FILE="${1#--out=}"
      shift
      ;;
    --compare)
      COMPARE_FILE="$2"
      shift 2
      ;;
    --compare=*)
      COMPARE_FILE="${1#--compare=}"
      shift
      ;;
    --help|-h)
      sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      PASS_ARGS+=("$1")
      shift
      ;;
  esac
done

PIONC_BIN="$(find_pionc)"
mkdir -p "$(dirname "$BIN")"
(cd "$APP_DIR" && "$PIONC_BIN" build "$BUILD_MODE" packages/sfbench -o "$BIN")

if [ "$BUILD_ONLY" -eq 1 ]; then
  echo "Built sfbench: $BIN"
  exit 0
fi

TMP_JSON=""
cleanup() {
  if [ -n "$TMP_JSON" ] && [ -f "$TMP_JSON" ]; then
    rm -f "$TMP_JSON"
  fi
}
trap cleanup EXIT

if [ "$WANT_JSON" -eq 1 ] || [ -n "$OUT_FILE" ] || [ -n "$COMPARE_FILE" ]; then
  TMP_JSON="$(mktemp)"
  RAW_TMP="$(mktemp)"
  "$BIN" --json "${PASS_ARGS[@]}" > "$RAW_TMP"
  python3 - "$RAW_TMP" "$TMP_JSON" << 'PYCLEAN'
import sys
raw = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read()
idx = raw.find("{")
if idx < 0:
    sys.stderr.write("bench.sh: no JSON object in sfbench output:\n" + raw + "\n")
    sys.exit(1)
if idx > 0:
    pre = raw[:idx].strip()
    if pre:
        sys.stderr.write(pre + "\n")
with open(sys.argv[2], "w", encoding="utf-8") as f:
    f.write(raw[idx:])
PYCLEAN
  rm -f "$RAW_TMP"
  if [ -n "$OUT_FILE" ]; then
    mkdir -p "$(dirname "$OUT_FILE")"
    cp "$TMP_JSON" "$OUT_FILE"
  fi
  if [ "$WANT_JSON" -eq 1 ]; then
    cat "$TMP_JSON"
  fi
  python3 - "$TMP_JSON" "$COMPARE_FILE" "$WANT_JSON" << 'PY'
import json, sys

cur_path, base_path, want_json = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
cur = json.load(open(cur_path, "r", encoding="utf-8"))

def fmt_delta(a, b, unit=""):
    d = b - a
    if a == 0:
        pct = "n/a" if d != 0 else "0.0%"
    else:
        pct = f"{(d / a) * 100.0:+.1f}%"
    if isinstance(a, int) and isinstance(b, int):
        return f"{a}{unit} -> {b}{unit} ({d:+d}, {pct})"
    return f"{a:.2f}{unit} -> {b:.2f}{unit} ({d:+.2f}, {pct})"

if not want_json:
    mode = cur.get("mode", "fake")
    rss_mb = cur.get("peak_rss_kb", 0) / 1024.0
    if cur.get("scenarios"):
        print(f"## monoid-bench ({mode}, peak_rss={rss_mb:.1f} MB)")
        if mode == "native":
            print("| Scenario | Frms | P50 ms | P95 ms | P99 ms | Max ms | >Budget% | P50 inst | Max inst | Made | Laid | Meas | Bound |")
            print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
            for s in cur["scenarios"]:
                print(
                    f"| {s['name']} | {s['drawn_frames']} | {s['frame_p50_ms']:.2f} | {s['frame_p95_ms']:.2f} | "
                    f"{s['frame_p99_ms']:.2f} | {s['frame_max_ms']:.2f} | {s['over_budget_pct']:.1f}% | "
                    f"{s['p50_insts']:.0f} | {s['max_insts']} | {s['total_made']} | {s['total_laid']} | "
                    f"{s['total_meas']} | {s['total_bound']} |"
                )
        else:
            print("| Scenario | Frms | Made | LetGo | Comp | Laid | Meas | Bound | MaxMade | MaxLaid | MaxMeas | MaxBound | P50 inst | P95 inst | Max inst |")
            print("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
            for s in cur["scenarios"]:
                print(
                    f"| {s['name']} | {s['drawn_frames']} | {s['total_made']} | {s['total_let_go']} | {s['total_comp']} | "
                    f"{s['total_laid']} | {s['total_meas']} | {s['total_bound']} | {s['max_frame_made']} | "
                    f"{s['max_frame_laid']} | {s['max_frame_meas']} | {s['max_frame_bound']} | "
                    f"{s['p50_insts']:.0f} | {s['p95_insts']:.0f} | {s['max_insts']} |"
                )
    if cur.get("gpu_replay"):
        ren = cur["gpu_replay"][0].get("renderer", "GPU")
        print(f"\n## monoid-bench GPU replay ({ren}, offscreen_fbo=true, excludes_partial_update=true, peak_rss={rss_mb:.1f} MB)")
        print("| Scenario | Frms | Runs | GPU P50 ms | GPU P95 ms | GPU P99 ms | GPU Max ms | Avg Inst | >8ms% |")
        print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
        for g in cur["gpu_replay"]:
            print(
                f"| {g['name']} | {g['frames']} | {g['runs']} | {g['gpu_p50_ms']:.2f} | {g['gpu_p95_ms']:.2f} | "
                f"{g['gpu_p99_ms']:.2f} | {g['gpu_max_ms']:.2f} | {g['insts_avg']:.0f} | {g['frames_over_8ms_pct']:.1f}% |"
            )

if base_path:
    base = json.load(open(base_path, "r", encoding="utf-8"))
    base_sc = {s["name"]: s for s in base.get("scenarios", [])}
    cur_sc = {s["name"]: s for s in cur.get("scenarios", [])}
    if base_sc and cur_sc:
        out_stream = sys.stderr if want_json else sys.stdout
        print("\n### Baseline Diff (scenarios)", file=out_stream)
        print("| Scenario | Laid | Meas | Max Inst | P50 ms | P95 ms |", file=out_stream)
        print("|---|---|---|---|---|---|", file=out_stream)
        for name in cur_sc:
            if name not in base_sc:
                continue
            b, c = base_sc[name], cur_sc[name]
            print(
                f"| {name} | {fmt_delta(b['total_laid'], c['total_laid'])} | "
                f"{fmt_delta(b['total_meas'], c['total_meas'])} | "
                f"{fmt_delta(b['max_insts'], c['max_insts'])} | "
                f"{fmt_delta(b['frame_p50_ms'], c['frame_p50_ms'], 'ms')} | "
                f"{fmt_delta(b['frame_p95_ms'], c['frame_p95_ms'], 'ms')} |",
                file=out_stream,
            )
    base_g = {g["name"]: g for g in base.get("gpu_replay", [])}
    cur_g = {g["name"]: g for g in cur.get("gpu_replay", [])}
    if base_g and cur_g:
        out_stream = sys.stderr if want_json else sys.stdout
        print("\n### Baseline Diff (gpu_replay)", file=out_stream)
        print("| Scenario | GPU P50 ms | GPU P95 ms | GPU Max ms | >8ms% |", file=out_stream)
        print("|---|---|---|---|---|", file=out_stream)
        for name in cur_g:
            if name not in base_g:
                continue
            b, c = base_g[name], cur_g[name]
            print(
                f"| {name} | {fmt_delta(b['gpu_p50_ms'], c['gpu_p50_ms'], 'ms')} | "
                f"{fmt_delta(b['gpu_p95_ms'], c['gpu_p95_ms'], 'ms')} | "
                f"{fmt_delta(b['gpu_max_ms'], c['gpu_max_ms'], 'ms')} | "
                f"{fmt_delta(b['frames_over_8ms_pct'], c['frames_over_8ms_pct'], '%')} |",
                file=out_stream,
            )
PY
else
  exec "$BIN" "${PASS_ARGS[@]}"
fi
