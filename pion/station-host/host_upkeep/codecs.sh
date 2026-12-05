#!/bin/sh
# Invoke from the repository root with the pinned pionc and codecgen on PATH.
set -eu
pkg=pion/station-host/host_upkeep
mode=${1:-check}
compiler=${PIONC:-pionc}
generator=${CODECGEN:-codecgen}
for sub in routes_wire move_page move_wire release_wire; do
  "$generator" "$mode" --pionc "$compiler" --pkg "$pkg/$sub" --out "$pkg/$sub/src/schema_codec_gen.pion"
done

# query defs includes transitive dependencies. station_store also declares a
# HandedToken, so select this package's definitions before generating its file.
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
"$compiler" query defs --json "$pkg" > "$tmp/all"
python3 - "$tmp/all" "$tmp/local" <<'PYCODE'
import json, sys
with open(sys.argv[1]) as f:
    source = json.load(f)
with open(sys.argv[2], "w") as f:
    json.dump({"defs": [d for d in source["defs"] if d["pkg"] == "host_upkeep"]}, f)
PYCODE
"$generator" "$mode" --pkg "$pkg" --defs-json "$tmp/local" --out "$pkg/src/handed_codec_gen.pion"
