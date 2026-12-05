#!/bin/bash
# still.fail's app in a browser, on the web's own core (web/mbui.html, web/src/mbui/core.ts): the pure-Pion app
# (build-stillfail.sh web: host.js and app.js, which web/src/mbui/core.ts loads, the wasm and the modules they import)
# and the files it carries (scripts/assets) put where the web's build serves them, web/public/mbui (ignored);
# `pnpm run build:cloud` then makes it every page of the web app's (web/vite.config.ts), `pnpm dev:web` serves it at
# /mbui.html. MBUI_WEB_OUT: another directory than web/public/mbui.
#   scripts/web-app.sh
set -e
D="$(cd "$(dirname "$0")" && pwd)"
. "$D/env.sh"
out=${MBUI_WEB_OUT:-$SF_SRC/web/public/mbui}
case ${STILLFAIL_UI:-pion} in
  pion) ;;
  *) echo "web-app.sh: the UI is pion's alone, not $STILLFAIL_UI" >&2; exit 1 ;;
esac
mkdir -p "$out"
# (what an earlier build left there goes: a page loads only one app.js beside one host.js)
find "$out" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
bash "$D/assets" "$out/assets" > /dev/null
sh "$D/build-stillfail.sh" web "$out"
# (its index.html is the bundle's own page without still.fail's core: served at /mbui/ it would be an app that signs
# no one in, where the single-page fallback gives the app's page)
rm -f "$out/index.html"
# Cloudflare's static assets take no file over 25 MiB: a deploy with one fails at upload, after the build
big=$(find "$out" -type f -size +25600k)
[ -z "$big" ] || { echo "web-app.sh: over Cloudflare's 25 MiB a file: $big" >&2; exit 1; }
