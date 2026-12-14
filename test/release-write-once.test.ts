import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { VERSIONED, isImmutableRelease } from "../cloud/src/release-names.ts";
import { TUI_ARCHIVE } from "../cloud/src/install-tui.ts";

// FB-138: Publish stable ran twice for 0.1.13817 (2026-12-09) and put a second Windows installer over the first under
// the same name, which the cloud serves as never changing (a year, kept at the edge): data centers that had kept the
// first answered it, 4 bytes longer, against a feed naming the second's size and SHA-256. A name the cloud serves so is
// written once by scripts/release-put.sh.

const root = fileURLToPath(new URL("..", import.meta.url));
const script = readFileSync(join(root, "scripts/release-put.sh"), "utf8");

test("release-put.sh writes once exactly the names the cloud serves as never changing", () => {
  const re = /^immutable_re='([^']+)'$/m.exec(script)?.[1];
  assert.ok(re, "release-put.sh says immutable_re");
  assert.equal(re, `${VERSIONED.source}|${TUI_ARCHIVE.source}`.replaceAll("\\/", "/"), "the cloud's VERSIONED and TUI_ARCHIVE, as ERE");
  const names = [
    "desktop/monoid-0.1.13817-x64-win.exe", "desktop/stillfail-beta-0.1.13900-arm64-win.exe.raw.zst",
    "desktop/monoid-0.1.13817-x64-win.exe.from-13622.delta", "desktop/stillfail-0.1.13817-arm64-mac.zip",
    "desktop/stillfail-0.1.13817-arm64-mac.zip.blockmap", "android/stillfail-13817.apk", "android/monoid-beta-13900.apk.from-13899.delta",
    "natives/mesh-linux-x64-7979c3db5ac303694108e8a9.tar.gz", "fonts/inter.woff2",
    "tui/monoid-tui-0.1.5-0123456789abcdef-linux-x64.tar.gz", "node/node-v24.1.0-linux-x64.tar.gz",
    // the feeds, the station's packages named the same each time, signatures: put again each release
    "win/latest.json", "win-arm64/beta/latest.json", "station.json", "desktop/stillfail.yml", "desktop/monoid-0.1.13817-x64-win.exe.sig",
    "station/stillfail-station-linux-x64.tar.gz", "modules/foo/latest.json", "staged/1796-abc/desktop/monoid-0.1.13817-x64-win.exe",
  ];
  const shell = spawnSync("sh", ["-c", `immutable_re='${re}'; for n in "$@"; do printf '%s\\n' "$n" | grep -Eq "$immutable_re" && echo yes || echo no; done`, "sh", ...names], { encoding: "utf8" });
  assert.equal(shell.status, 0, shell.stderr);
  assert.deepEqual(shell.stdout.trim().split("\n"), names.map((n) => (isImmutableRelease(n) ? "yes" : "no")));
  // (beta and stable never share a name: the same commit released to both is two names)
  assert.notEqual("desktop/monoid-beta-0.1.13817-x64-win.exe", "desktop/monoid-0.1.13817-x64-win.exe");
});

/** A bucket in a directory behind a fake curl (Cloudflare's API) and no wrangler; each upload logged. */
function fakeBucket(t: { after(fn: () => void): void }) {
  const tmp = mkdtempSync(join(tmpdir(), "release-write-once-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin");
  const bucket = join(tmp, "bucket");
  const log = join(tmp, "puts.log");
  mkdirSync(bin);
  mkdirSync(bucket);
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= status= url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -w) shift; status=$1 ;; -H|--resolve|--connect-timeout|--speed-limit|--speed-time|-X) shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
key=\${url#*/objects/}
obj="$FAKE_BUCKET/$key"
if [ -n "$upload" ]; then
  mkdir -p "$(dirname "$obj")"; cp "$upload" "$obj"; echo "$key" >> "$FAKE_LOG"; echo '{"success":true}'
elif [ -n "$status" ]; then
  [ "\${FAKE_API:-}" = down ] && { printf 503; exit 0; }
  [ -f "$obj" ] || { printf 404; exit 0; }
  cp "$obj" "$out"; printf 200
elif [ -n "$out" ]; then
  [ -f "$obj" ] || exit 22
  cp "$obj" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\necho 'wrangler: failed' >&2\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const release = join(tmp, "release");
  const stage = (files: Record<string, string>) => {
    rmSync(release, { recursive: true, force: true });
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(release, name)), { recursive: true });
      writeFileSync(join(release, name), body);
    }
  };
  const put = (env: Record<string, string> = {}) => spawnSync("sh", [join(root, "scripts/release-put.sh"), release], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, FAKE_LOG: log, ...env },
  });
  const object = (name: string) => (existsSync(join(bucket, name)) ? readFileSync(join(bucket, name), "utf8") : null);
  const puts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { stage, put, object, puts, bucket };
}

const EXE = "desktop/monoid-0.1.13817-x64-win.exe";
const FEED = "win/latest.json";

test("a stable run made again never puts other bytes over a published installer", (t) => {
  const b = fakeBucket(t);
  b.stage({ [EXE]: "first run's installer", [FEED]: '{"size":25626728}' });
  let r = b.put();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(b.puts(), [EXE, FEED]);

  // the run made again builds the same version anew: other bytes, a feed naming them
  b.stage({ [EXE]: "second run's installer", [FEED]: '{"size":25626724}' });
  r = b.put();
  assert.notEqual(r.status, 0, "refused");
  assert.match(r.stderr, /desktop\/monoid-0\.1\.13817-x64-win\.exe is in the bucket already with other bytes/);
  assert.match(r.stderr, /re-run only its failed jobs/);
  assert.equal(b.object(EXE), "first run's installer", "the published installer as it was");
  assert.equal(b.object(FEED), '{"size":25626728}', "nor its feed: the files go first, the feeds only after them all");
  assert.deepEqual(b.puts(), [EXE, FEED]);
});

test("the same bytes again (a put tried again, a job re-run) are not put again; mutable names are put each time", (t) => {
  const b = fakeBucket(t);
  b.stage({ [EXE]: "installer", [FEED]: "feed 1", "desktop/monoid-0.1.13817-x64-win.exe.sig": "sig 1" });
  assert.equal(b.put().status, 0);
  b.stage({ [EXE]: "installer", [FEED]: "feed 2", "desktop/monoid-0.1.13817-x64-win.exe.sig": "sig 2" });
  const r = b.put();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /desktop\/monoid-0\.1\.13817-x64-win\.exe there already, these very bytes: not put again/);
  assert.deepEqual(b.puts().filter((k) => k === EXE), [EXE], "the installer put once");
  assert.equal(b.object(FEED), "feed 2");
  assert.equal(b.object("desktop/monoid-0.1.13817-x64-win.exe.sig"), "sig 2");
});

test("natives/: another build of the same source key keeps the one there", (t) => {
  const b = fakeBucket(t);
  const native = "natives/mesh-linux-x64-7979c3db5ac303694108e8a9.tar.gz";
  b.stage({ [native]: "build A" });
  assert.equal(b.put().status, 0);
  b.stage({ [native]: "build B" });
  const r = b.put();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(b.object(native), "build A");
});

test("what the bucket holds not known: never put blind", (t) => {
  const b = fakeBucket(t);
  b.stage({ [EXE]: "installer" });
  const r = b.put({ FAKE_API: "down" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not tell what the bucket holds as desktop\/monoid-0\.1\.13817-x64-win\.exe \(try 3\)/);
  assert.equal(b.object(EXE), null);
});

test("a rerun refused one name written once puts nothing beside it: not its .sig, not another installer", (t) => {
  const b = fakeBucket(t);
  const SIG = `${EXE}.sig`;
  const ARM = "desktop/monoid-0.1.13817-arm64-win.exe";
  b.stage({ [EXE]: "first build", [SIG]: "first build's signature" });
  assert.equal(b.put().status, 0);

  // the job re-run builds the installer anew, signs it anew, and builds another one the first never put
  b.stage({ [EXE]: "second build", [SIG]: "second build's signature", [ARM]: "arm64 build", [FEED]: "feed" });
  const r = b.put();
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /desktop\/monoid-0\.1\.13817-x64-win\.exe is in the bucket already with other bytes/);
  assert.match(r.stderr, /nothing put/);
  assert.equal(b.object(SIG), "first build's signature", "the signature still the installer's");
  assert.equal(b.object(ARM), null);
  assert.equal(b.object(FEED), null);
  assert.deepEqual(b.puts().sort(), [EXE, SIG]);
});
