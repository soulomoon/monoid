#!/bin/sh
# What the directories hold, as a key (16 hex digits): their files' names, sizes and modification times (the CI caches
# saved by it, .github/workflows/preview.yml: one holding what the restored one held is not saved again).
#   sh pion/app/scripts/held.sh DIR…
# Not their contents: what is given is HBC_CACHE (core.hbc named by what it is made of), whose files are not changed in
# place. The time too: the Actions cache, rsync -a and mv keep a file's time, so only a file written again moves it.
# (perl's stat: the same on macOS, Linux and Windows' Git Bash; sha256sum where there is no shasum: Windows' Git Bash)
if command -v shasum > /dev/null; then sum() { shasum -a 256; }; else sum() { sha256sum; }; fi
find "$@" -type f ! -name "*.lock" 2>/dev/null | LC_ALL=C sort \
  | perl -ne 'chomp; my @s = stat($_); print "$_\t", ($s[7] // 0), "\t", ($s[9] // 0), "\n"' | sum | cut -c1-16
