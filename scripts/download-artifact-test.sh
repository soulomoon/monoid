#!/bin/bash
# scripts/download-artifact.sh against a server of its own on 127.0.0.1 (GitHub's API and the blob it redirects to): an
# artifact downloaded whole is unzipped into DEST; one cut midway is taken on by Range (mbui-size 43955196994's idle,
# 2026-11-16: Azure's stream cut at 49%, download-artifact out with 0 and half a zip); one whose bytes are not its digest
# is downloaded again; one never whole, or never listed, leaves no DEST, exits 1, or 0 with --optional.
set -u
d=$(cd "$(dirname "$0")" && pwd)
t=$(mktemp -d)
srv=
trap '[ -z "$srv" ] || { kill "$srv"; wait "$srv"; } 2>/dev/null; rm -rf "$t"' EXIT
fail() {
  echo "download-artifact-test: $*" >&2
  [ ! -e "$t/log" ] || sed 's/^/  served: /' "$t/log" >&2
  [ ! -e "$t/err" ] || sed 's/^/  said: /' "$t/err" >&2
  exit 1
}

# A real zip: a line and 64 KiB of bytes, stored, so a cut at half is a cut inside a file
python3 - "$t/art.zip" "$t/art2.zip" "$t/art2-old.zip" <<'EOF'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_STORED) as z:
    z.writestr("hello.txt", "whole\n")
    z.writestr("sub/data.bin", bytes((i * 7 + 3) % 251 for i in range(65536)))
with zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_STORED) as z:
    z.writestr("second.txt", "from-art2\n")
    z.writestr("shared.txt", "newer\n")
with zipfile.ZipFile(sys.argv[3], "w", zipfile.ZIP_STORED) as z:
    z.writestr("shared.txt", "older\n")
EOF

# The server. Each run id says how it behaves; what it served is a line of the log.
#   ok: a 302 to the blob, the blob whole
#   resume: the blob cut at half unless asked by Range, then the range asked (206)
#   badsum: the first download bytes as long as the zip and not it, then the zip
#   cut-*: every download cut at half of what was asked
#   list502: the list 502 once, then as ok; list502always: always 502
#   merge-ok: paginated (100 dummy + page 2 real matches, expired, duplicate id, non-matching)
#   merge-empty: 0 matching artifacts
#   merge-resume: one matched artifact cut at half then resumed, second whole
#   merge-partial-cut-*: first matched artifact succeeds, second always cut
#   list-delayed: HTTP 200 with empty artifacts on try 1, then real artifact on try 2 (tests pipefail + jq -e retry)
#   merge-badjson: HTTP 200 with malformed JSON on try 1, then real artifacts on try 2
cat > "$t/server.mjs" <<'EOF'
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
const [zipPath, zip2Path, zip2OldPath, logPath] = process.argv.slice(2);
const zip = fs.readFileSync(zipPath);
const zip2 = fs.readFileSync(zip2Path);
const zip2Old = fs.readFileSync(zip2OldPath);
const sha = (buf) => "sha256:" + crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
const digest = sha(zip);
const digest2 = sha(zip2);
const digest2Old = sha(zip2Old);
const blobs = { art1: zip, art2: zip2, art2old: zip2Old };
const counts = new Map();
const count = (k) => { const n = (counts.get(k) ?? 0) + 1; counts.set(k, n); return n; };
const log = (s) => fs.appendFileSync(logPath, s + "\n");
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const base = `http://127.0.0.1:${server.address().port}`;
  let m;
  if ((m = u.pathname.match(/^\/repos\/o\/r\/actions\/runs\/([^/]+)\/artifacts$/))) {
    const run = m[1];
    const page = Number(u.searchParams.get("page") ?? "1");
    const n = count(`list ${run} p${page}`);
    log(`${run} list p${page} ${n} auth=${req.headers.authorization === "Bearer t0ken"}`);
    if (req.headers.authorization !== "Bearer t0ken") { res.writeHead(401).end(); return; }
    if (run === "list502always" || (run === "list502" && n === 1)) { res.writeHead(502).end("bad gateway"); return; }
    if (run === "list-delayed" && n === 1) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 0, artifacts: [] }));
      return;
    }
    if (run === "merge-badjson") {
      if (n === 1) { res.writeHead(200, { "content-type": "application/json" }).end("{not-json"); return; }
      const artifacts = [
        { id: 10, name: "natives-linux-x64-other-abc", expired: false, size_in_bytes: zip.length, digest, archive_download_url: `${base}/zip/${run}/art1` },
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 1, artifacts }));
      return;
    }
    if (run === "merge-ok") {
      // Page 1: 99 unrelated items + older duplicate of natives-linux-x64-readers-abc (id 100)
      // Page 2: expired match, newer duplicate (id 200), second match (id 201), unrelated item
      if (page === 1) {
        const artifacts = [];
        for (let i = 0; i < 99; i++) {
          artifacts.push({ id: i + 1, name: `other-${i}`, expired: false, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` });
        }
        artifacts.push({ id: 100, name: "natives-linux-x64-readers-abc", expired: false, size_in_bytes: zip2Old.length, digest: digest2Old, archive_download_url: `${base}/zip/${run}/art2old` });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 104, artifacts }));
        return;
      }
      if (page === 2) {
        const artifacts = [
          { id: 150, name: "natives-linux-x64-expired-abc", expired: true, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` },
          { id: 200, name: "natives-linux-x64-readers-abc", expired: false, size_in_bytes: zip2.length, digest: digest2, archive_download_url: `${base}/zip/${run}/art2` },
          { id: 201, name: "natives-harness-abc", expired: false, size_in_bytes: zip.length, digest, archive_download_url: `${base}/zip/${run}/art1` },
          { id: 202, name: "natives-mac-reader-abc", expired: false, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` },
        ];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 104, artifacts }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 104, artifacts: [] }));
      return;
    }
    if (run === "merge-empty") {
      const artifacts = [
        { id: 1, name: "unrelated-abc", expired: false, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` },
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 1, artifacts }));
      return;
    }
    if (run === "merge-resume" || run.startsWith("merge-partial-cut-")) {
      const artifacts = [
        { id: 10, name: "natives-linux-x64-other-abc", expired: false, size_in_bytes: zip.length, digest, archive_download_url: `${base}/zip/${run}/art1` },
        { id: 11, name: "natives-linux-x64-readers-abc", expired: false, size_in_bytes: zip2.length, digest: digest2, archive_download_url: `${base}/zip/${run}/art2` },
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 2, artifacts }));
      return;
    }
    const name = u.searchParams.get("name");
    const artifacts = [
      { name, expired: true, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` },
      { name: name + "-other", expired: false, size_in_bytes: 1, digest: "sha256:00", archive_download_url: `${base}/gone` },
      { name, expired: false, size_in_bytes: zip.length, digest, archive_download_url: `${base}/zip/${run}/art1` },
    ];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ total_count: 3, artifacts }));
    return;
  }
  if ((m = u.pathname.match(/^\/zip\/([^/]+)\/([^/]+)$/))) {
    log(`${m[1]} redirect ${m[2]} auth=${req.headers.authorization === "Bearer t0ken"}`);
    if (req.headers.authorization !== "Bearer t0ken") { res.writeHead(401).end(); return; }
    res.writeHead(302, { Location: `${base}/blob/${m[1]}/${m[2]}?sig=s` }).end();
    return;
  }
  if ((m = u.pathname.match(/^\/blob\/([^/]+)\/([^/]+)$/))) {
    const run = m[1];
    const key = m[2];
    const data = blobs[key] ?? zip;
    const n = count(`blob ${run} ${key}`);
    const range = req.headers.range ?? "";
    log(`${run} blob ${key} ${n} range=${range || "-"} auth=${req.headers.authorization !== undefined}`);
    // (as Azure: a signed URL asked with an Authorization it does not know is refused)
    if (req.headers.authorization !== undefined) { res.writeHead(403).end(); return; }
    let from = 0;
    const r = range.match(/^bytes=(\d+)-$/);
    if (r && run !== "badsum") from = Number(r[1]);
    let body = data.subarray(from);
    if (run === "badsum" && n === 1) body = Buffer.alloc(data.length, 0x5a);
    const cut = run.startsWith("cut-")
      || (run === "resume" && from === 0)
      || (run === "merge-resume" && key === "art1" && from === 0)
      || (run.startsWith("merge-partial-cut-") && key === "art2");
    const head = from > 0
      ? [206, { "content-length": body.length, "content-range": `bytes ${from}-${data.length - 1}/${data.length}` }]
      : [200, { "content-length": body.length, "accept-ranges": "bytes" }];
    res.writeHead(...head);
    if (cut) {
      res.write(body.subarray(0, Math.floor(body.length / 2)), () => res.destroy());
    } else {
      res.end(body);
    }
    return;
  }
  res.writeHead(404).end();
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
EOF
mkfifo "$t/port"
node "$t/server.mjs" "$t/art.zip" "$t/art2.zip" "$t/art2-old.zip" "$t/log" > "$t/port" &
srv=$!
read -r port < "$t/port" || fail "the server said no port"
half=$(( $(wc -c < "$t/art.zip") / 2 ))

export GITHUB_REPOSITORY=o/r GH_TOKEN=t0ken GITHUB_API_URL="http://127.0.0.1:$port/" DOWNLOAD_ARTIFACT_PAUSE=0
unset GITHUB_TOKEN
get() { bash "$d/download-artifact.sh" "$@" 2> "$t/err"; }
whole() {
  [ "$(cat "$1/hello.txt" 2>/dev/null)" = whole ] || fail "$1: hello.txt not unzipped"
  python3 -c 'import sys; sys.exit(open(sys.argv[1], "rb").read() != bytes((i * 7 + 3) % 251 for i in range(65536)))' \
    "$1/sub/data.bin" || fail "$1: sub/data.bin not as zipped"
}
served() { grep -c "^$1 " "$t/log"; }

# 1. 302 then the blob whole; the token given to GitHub's API alone, never to the blob
get ok art "$t/ok/in" || fail "ok: exit $?: $(cat "$t/err")"
whole "$t/ok/in"
! grep -q '^ok blob .* auth=true' "$t/log" || fail "ok: the token was sent to the blob"
# (a DEST already there is replaced, nothing of it left)
mkdir -p "$t/ok/in/stale"
get ok art "$t/ok/in" || fail "ok again: exit $?"
whole "$t/ok/in"
[ ! -e "$t/ok/in/stale" ] || fail "ok: what DEST held before is left in it"

# 2. cut at half, then taken on from there by Range (206): whole
get resume art "$t/resume" || fail "resume: exit $?: $(cat "$t/err")"
whole "$t/resume"
grep -q "^resume blob art1 2 range=bytes=$half- " "$t/log" || fail "resume: its second try asked no range from $half"
[ "$(served 'resume blob')" = 2 ] || fail "resume: $(served 'resume blob') downloads, not 2"

# 3. bytes not its digest: thrown away and downloaded again
get badsum art "$t/badsum" || fail "badsum: exit $?: $(cat "$t/err")"
whole "$t/badsum"
grep -q 'sha256' "$t/err" || fail "badsum: said nothing of its digest: $(cat "$t/err")"
grep -q '^badsum blob art1 2 range=- ' "$t/log" || fail "badsum: the second download was no whole one"

# 4. never whole: no DEST, with --optional 0 and a warning, without it 1
get --optional cut-opt art "$t/cut/opt" || fail "cut, optional: exit $?"
[ ! -e "$t/cut/opt" ] || fail "cut, optional: DEST left"
[ ! -e "$t/cut" ] || fail "cut, optional: DEST's directory made"
grep -q '^::warning::' "$t/err" || fail "cut, optional: no warning: $(cat "$t/err")"
[ "$(served 'cut-opt blob')" = 3 ] || fail "cut-opt: $(served 'cut-opt blob') downloads, not 3"
get cut-req art "$t/cut/req"
code=$?
[ $code = 1 ] || fail "cut: exit $code, not 1"
[ ! -e "$t/cut/req" ] || fail "cut: DEST left"

# 5. the list failing once: tried again; failing always: no DEST, 0 with --optional
get list502 art "$t/list" || fail "list502: exit $?: $(cat "$t/err")"
whole "$t/list"
[ "$(served 'list502 list')" = 2 ] || fail "list502: listed $(served 'list502 list') times, not 2"
get --optional list502always art "$t/never" || fail "list502always, optional: exit $?"
[ ! -e "$t/never" ] || fail "list502always: DEST left"
[ "$(served 'list502always list')" = 3 ] || fail "list502always: listed $(served 'list502always list') times, not 3"
get list502always art "$t/never"
[ $? = 1 ] || fail "list502always: not 1 without --optional"

# 6. --merge: pagination across pages, dedup keeping newest id, skipping expired and non-matching patterns
get --merge merge-ok "$t/merge-ok" 'natives-linux-x64-*-abc' 'natives-harness-abc' || fail "merge-ok: exit $?: $(cat "$t/err")"
whole "$t/merge-ok"
[ "$(cat "$t/merge-ok/second.txt" 2>/dev/null)" = from-art2 ] || fail "merge-ok: second.txt missing"
[ "$(cat "$t/merge-ok/shared.txt" 2>/dev/null)" = newer ] || fail "merge-ok: picked older duplicate instead of newest id"
[ "$(served 'merge-ok list')" = 2 ] || fail "merge-ok: expected 2 list pages, got $(served 'merge-ok list')"
! grep -q '^merge-ok blob art2old ' "$t/log" || fail "merge-ok: downloaded older duplicate artifact"

# 7. --merge --allow-empty: 0 matches makes empty DEST and exits 0 with no warning; without --allow-empty exits 1
get --merge --allow-empty merge-empty "$t/merge-empty" 'natives-linux-x64-*-abc' || fail "merge-empty --allow-empty: exit $?: $(cat "$t/err")"
[ -d "$t/merge-empty" ] || fail "merge-empty --allow-empty: DEST dir not created"
[ -z "$(ls -A "$t/merge-empty")" ] || fail "merge-empty --allow-empty: DEST not empty"
! grep -q '^::warning::' "$t/err" || fail "merge-empty --allow-empty: unexpected warning: $(cat "$t/err")"
get --merge merge-empty "$t/merge-empty-req" 'natives-linux-x64-*-abc'
[ $? = 1 ] || fail "merge-empty without --allow-empty: not 1"
[ ! -e "$t/merge-empty-req" ] || fail "merge-empty without --allow-empty: DEST left"

# 8. --merge with Range resume on one artifact and atomic merge of both
get --merge merge-resume "$t/merge-resume" 'natives-linux-x64-*-abc' || fail "merge-resume: exit $?: $(cat "$t/err")"
whole "$t/merge-resume"
[ "$(cat "$t/merge-resume/second.txt" 2>/dev/null)" = from-art2 ] || fail "merge-resume: second.txt missing"
grep -q "^merge-resume blob art1 2 range=bytes=$half- " "$t/log" || fail "merge-resume: art1 not resumed from $half"

# 9. --merge partial failure (first whole, second always cut): no DEST left, exits 1 (or 0 + warning with --optional)
get --merge merge-partial-cut-req "$t/merge-cut/req" 'natives-linux-x64-*-abc'
[ $? = 1 ] || fail "merge-partial-cut-req: not 1"
[ ! -e "$t/merge-cut/req" ] || fail "merge-partial-cut-req: partial DEST left behind"
get --optional --merge merge-partial-cut-opt "$t/merge-cut/opt" 'natives-linux-x64-*-abc' || fail "merge-partial-cut-opt: exit $?"
[ ! -e "$t/merge-cut/opt" ] || fail "merge-partial-cut-opt: partial DEST left behind"
grep -q '^::warning::' "$t/err" || fail "merge-partial-cut-opt: no warning"

# 10. --allow-empty rejected without --merge
get --allow-empty ok art "$t/bad-flag"
[ $? = 2 ] || fail "allow-empty without --merge: expected exit 2"

# 11. pipefail: jq -er miss on try 1 must retry instead of being masked by | tr -d '\r'
get list-delayed art "$t/list-delayed" || fail "list-delayed: exit $?: $(cat "$t/err")"
whole "$t/list-delayed"
[ "$(served 'list-delayed list')" = 2 ] || fail "list-delayed: listed $(served 'list-delayed list') times, not 2"

# 12. pipefail in --merge: malformed JSON on try 1 must retry and succeed on try 2
get --merge merge-badjson "$t/merge-badjson" 'natives-linux-x64-*-abc' || fail "merge-badjson: exit $?: $(cat "$t/err")"
whole "$t/merge-badjson"
[ "$(served 'merge-badjson list')" = 2 ] || fail "merge-badjson: listed $(served 'merge-badjson list') times, not 2"

echo "download-artifact-test: ok"
