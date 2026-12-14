import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// What a CI Mac job handed the put stays in the bucket until the put has put everything: a put cancelled on the way
// (main 912c3551, 2026-11-03) is rerun from the same handover, and found it deleted (404) when taking it back deleted it.
test("a handover is taken back again by a rerun of the put, and deleted only by --drop", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-hand-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin");
  const bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(bucket);
  // Cloudflare's R2 API as a directory: each object a file named by its key, / as _.
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; https://*) url=$1 ;; esac
  shift
done
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = (...args: string[]) => spawnSync("sh", [join(root, "scripts/release-put.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket },
  });

  const made = join(tmp, "made");
  mkdirSync(made);
  writeFileSync(join(made, "station.json"), "{}");
  let result = run("--hand", made);
  assert.equal(result.status, 0, result.stderr);
  const key = result.stdout.trim().split("\n").at(-1)!;
  assert.match(key, /^staged\/\d+-[0-9a-f]+\/hand-[0-9a-f]+\.tar$/);

  // The put, then its rerun, each take it back.
  for (const attempt of ["first", "rerun"]) {
    const dir = join(tmp, attempt);
    result = run("--unhand", dir, key);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(dir, "station.json"), "utf8"), "{}");
  }

  result = run("--drop", key);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(bucket, key.replaceAll("/", "_"))), false);
});

// The deltas job takes the station's staged archives back (--unstage) to make their deltas; the put after finds them
// taken, puts them without getting them again, and deletes what was staged as before.
test("--unstage takes staged files back beside their markers; the put then puts them and drops the staged copies", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-unstage-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), bucket = join(tmp, "bucket"), log = join(tmp, "gets");
  mkdirSync(bin);
  mkdirSync(bucket);
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; https://*) url=$1 ;; esac
  shift
done
key=\${url#*/objects/}
object="$FAKE_BUCKET/$(printf %s "$key" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then echo "$key" >> "$FAKE_GETS"; [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = (...args: string[]) => spawnSync("sh", [join(root, "scripts/release-put.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, FAKE_GETS: log },
  });
  const dir = join(tmp, "release");
  mkdirSync(join(dir, "beta"), { recursive: true });
  writeFileSync(join(dir, "beta/stillfail-station-linux-x64.tar.gz"), "archive");
  writeFileSync(join(dir, "station-beta.json"), "{}");
  let result = run("--stage", dir);
  assert.equal(result.status, 0, result.stderr);
  const marker = join(dir, "beta/stillfail-station-linux-x64.tar.gz.staged");
  const staged = readFileSync(marker, "utf8").trim();

  result = run("--unstage", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, "beta/stillfail-station-linux-x64.tar.gz"), "utf8"), "archive");
  assert.ok(existsSync(marker), "the marker stays, for the put to drop what was staged");
  const gets = readFileSync(log, "utf8");

  result = run(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, "utf8"), gets, "not got again");
  assert.equal(readFileSync(join(bucket, "beta_stillfail-station-linux-x64.tar.gz"), "utf8"), "archive");
  assert.equal(existsSync(join(bucket, staged.replaceAll("/", "_"))), false, "the staged copy deleted");
  assert.equal(existsSync(marker), false);
});

// A deltas-station job (one platform's, STILLFAIL_UNSTAGE_MATCH its platform) takes back its own package alone, not the
// other platforms' (~135 MB it would not use).
test("--unstage with STILLFAIL_UNSTAGE_MATCH takes back only the files naming it", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-unstage-match-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(bucket);
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; https://*) url=$1 ;; esac
  shift
done
key=\${url#*/objects/}
object="$FAKE_BUCKET/$(printf %s "$key" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = (env: Record<string, string>, ...args: string[]) => spawnSync("sh", [join(root, "scripts/release-put.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, ...env },
  });
  const dir = join(tmp, "release");
  mkdirSync(join(dir, "beta"), { recursive: true });
  const platforms = ["darwin-arm64", "linux-x64", "linux-arm64"];
  for (const p of platforms) writeFileSync(join(dir, `beta/stillfail-station-${p}.tar.gz`), p);
  let result = run({}, "--stage", dir);
  assert.equal(result.status, 0, result.stderr);
  for (const p of platforms) assert.equal(existsSync(join(dir, `beta/stillfail-station-${p}.tar.gz`)), false);

  result = run({ STILLFAIL_UNSTAGE_MATCH: "linux-x64" }, "--unstage", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, "beta/stillfail-station-linux-x64.tar.gz"), "utf8"), "linux-x64");
  assert.equal(existsSync(join(dir, "beta/stillfail-station-linux-arm64.tar.gz")), false, "not another platform's");
  assert.equal(existsSync(join(dir, "beta/stillfail-station-darwin-arm64.tar.gz")), false);
  for (const p of platforms) assert.ok(existsSync(join(dir, `beta/stillfail-station-${p}.tar.gz.staged`)), "every marker stays");

  result = run({ STILLFAIL_UNSTAGE_MATCH: "" }, "--unstage", dir);
  assert.equal(result.status, 0, result.stderr);
  for (const p of platforms) assert.equal(readFileSync(join(dir, `beta/stillfail-station-${p}.tar.gz`), "utf8"), p, "unset: all of them");
});

// An Android release's symbols (scripts/release.sh: symbols/android/…) are put by --files as its APK is, as x-xz; one
// that cannot be put is a warning, taken out all the same (not handed on to a put that would try it again), and the
// release goes on; the APK's failure is still the put's.
test("--files puts an Android release's symbols; their failure alone never fails it", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-symbols-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(bucket);
  // (a key starting with $FAKE_FAIL is refused; each put's content type beside it, as <object>.type)
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url= type= status=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; -w) shift; status=$1 ;; -H) shift; case "$1" in Content-Type:*) type=\${1#Content-Type: } ;; esac ;; https://*) url=$1 ;; esac
  shift
done
key=\${url#*/objects/}
object="$FAKE_BUCKET/$(printf %s "$key" | tr / _)"
if [ -n "$status" ]; then [ -f "$object" ] || { printf 404; exit 0; }; cp "$object" "$out"; printf 200
elif [ -n "$upload" ]; then case "$key" in "$FAKE_FAIL"*) [ -n "$FAKE_FAIL" ] && exit 22 ;; esac; cp "$upload" "$object"; printf %s "$type" > "$object.type"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = (fail: string, ...args: string[]) => spawnSync("sh", [join(root, "scripts/release-put.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, FAKE_FAIL: fail },
  });
  const made = (name: string) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "android/beta"), { recursive: true });
    mkdirSync(join(dir, "symbols/android"), { recursive: true });
    writeFileSync(join(dir, "android/stillfail-beta-8300.apk"), "apk");
    writeFileSync(join(dir, "android/beta/latest.json"), "{}");
    writeFileSync(join(dir, "symbols/android/stillfail-beta-8300.syms.xz"), "syms");
    return dir;
  };

  let dir = made("put");
  let result = run("", "--files", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(bucket, "symbols_android_stillfail-beta-8300.syms.xz"), "utf8"), "syms");
  assert.equal(readFileSync(join(bucket, "symbols_android_stillfail-beta-8300.syms.xz.type"), "utf8"), "application/x-xz");
  assert.equal(existsSync(join(dir, "symbols/android/stillfail-beta-8300.syms.xz")), false, "taken out once put");
  assert.ok(existsSync(join(dir, "android/beta/latest.json")), "the feed left for the put after");
  rmSync(bucket, { recursive: true });
  mkdirSync(bucket);

  dir = made("refused");
  result = run("symbols/", "--files", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning: symbols\/android\/stillfail-beta-8300\.syms\.xz not put/);
  assert.equal(readFileSync(join(bucket, "android_stillfail-beta-8300.apk"), "utf8"), "apk");
  assert.equal(existsSync(join(bucket, "symbols_android_stillfail-beta-8300.syms.xz")), false);
  assert.equal(existsSync(join(dir, "symbols/android/stillfail-beta-8300.syms.xz")), false, "not handed on");

  // (not there yet: the same bytes there are not put again, test/release-write-once.test.ts)
  rmSync(bucket, { recursive: true });
  mkdirSync(bucket);
  dir = made("apk-refused");
  result = run("android/stillfail-beta", "--files", dir);
  assert.notEqual(result.status, 0, "the APK's failure is the put's");
});

// Cloudflare's API as a fake curl for the tests below: each call said in $FAKE_LOG (its --resolve address or "dns",
// then the URL); a call at an address in $FAKE_DOWN, or to /accounts before its $FAKE_ACCOUNTS_AT'th call, fails as an
// unanswered connection; /accounts answers the account, an upload is put in $FAKE_BUCKET by its key.
const fakeApi = (bin: string) => {
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url= at=dns status=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; -w) shift; status=$1 ;; --resolve) shift; at=\${1##*:} ;; https://*) url=$1 ;; esac
  shift
done
kind=get; [ -z "$upload" ] || kind=put; [ -z "$status" ] || kind=look
echo "$at $url $kind" >> "$FAKE_LOG"
case " $FAKE_DOWN " in *" $at "*) exit 28 ;; esac
case "$url" in */client/v4/accounts)
  n=$(($(cat "$FAKE_LOG.accounts" 2>/dev/null || echo 0) + 1)); echo "$n" > "$FAKE_LOG.accounts"
  [ "$n" -ge "\${FAKE_ACCOUNTS_AT:-1}" ] || exit 28
  echo '{"result":[{"id":"0123456789abcdef0123456789abcdef"}]}'; exit 0 ;;
esac
case "$url" in */accounts/0123456789abcdef0123456789abcdef/*) ;; *) exit 22 ;; esac
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$status" ]; then [ -f "$object" ] || { printf 404; exit 0; }; cp "$object" "$out"; printf 200
elif [ -n "$upload" ]; then cp "$upload" "$object"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "dig"), "#!/bin/sh\nprintf '104.19.192.176\\n104.19.193.176\\n104.19.194.176\\n'\n");
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "dig", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
};

// The CI Mac's direct DNS gives Cloudflare's API's addresses: the first two are tried in turn, then the machine's own
// DNS, for the account as for the upload, with no wrangler to fall back on (a release job has no cloud/node_modules:
// main a1159d02f's android, its one address unanswered).
test("a put goes to the second direct address, then through the machine's DNS, when the first does not answer", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-direct-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  fakeApi(bin);
  for (const [down, ats] of [
    ["104.19.192.176", ["104.19.192.176", "104.19.193.176"]],
    ["104.19.192.176 104.19.193.176", ["104.19.192.176", "104.19.193.176", "dns"]],
  ] as const) {
    const case_ = join(tmp, down.replaceAll(" ", "_")), bucket = join(case_, "bucket"), log = join(case_, "log");
    mkdirSync(join(case_, "made/android"), { recursive: true });
    mkdirSync(bucket);
    writeFileSync(join(case_, "made/android/stillfail-beta-8300.apk"), "apk");
    const result = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", join(case_, "made")], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "",
        STILLFAIL_DIRECT_DNS: "223.5.5.5", FAKE_BUCKET: bucket, FAKE_LOG: log, FAKE_DOWN: down },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Cloudflare's API directly, at 104\.19\.192\.176\n/);
    assert.match(result.stdout, /uploaded android\/stillfail-beta-8300\.apk \(.*, api\)/);
    assert.equal(readFileSync(join(bucket, "android_stillfail-beta-8300.apk"), "utf8"), "apk");
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split(" "));
    const accounts = calls.filter(([, url]) => url!.endsWith("/client/v4/accounts")).map(([at]) => at);
    const uploads = calls.filter(([, url, kind]) => url!.includes("/objects/") && kind === "put").map(([at]) => at);
    assert.deepEqual(accounts, ats, "the account asked at each address in turn");
    assert.deepEqual(uploads, [ats.at(-1)!], "the upload goes directly to the working route promoted by /accounts");

    // When CLOUDFLARE_ACCOUNT_ID is already set (no /accounts probe), the upload itself still fails over across ats.
    const presetCase = join(tmp, `preset_${down.replaceAll(" ", "_")}`), presetBucket = join(presetCase, "bucket"), presetLog = join(presetCase, "log");
    mkdirSync(join(presetCase, "made/android"), { recursive: true });
    mkdirSync(presetBucket);
    writeFileSync(join(presetCase, "made/android/stillfail-beta-8300.apk"), "apk");
    const presetRes = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", join(presetCase, "made")], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        STILLFAIL_DIRECT_DNS: "223.5.5.5", FAKE_BUCKET: presetBucket, FAKE_LOG: presetLog, FAKE_DOWN: down },
    });
    assert.equal(presetRes.status, 0, presetRes.stderr);
    const presetUploads = readFileSync(presetLog, "utf8").trim().split("\n").map((line) => line.split(" ")).filter(([, url, kind]) => url!.includes("/objects/") && kind === "put").map(([at]) => at);
    assert.deepEqual(presetUploads, ats, "without /accounts probe, the upload fails over at each address in turn");
  }

  // If both direct IPs fail on /accounts (so DNS wins and becomes preferred) and later DNS fails on upload while the
  // second direct IP recovers, cf_curl still falls back to direct IPs instead of dropping them permanently.
  const flip = join(tmp, "dns_then_direct"), flipBucket = join(flip, "bucket"), flipLog = join(flip, "log");
  mkdirSync(join(flip, "made/android"), { recursive: true });
  mkdirSync(flipBucket);
  writeFileSync(join(flip, "made/android/stillfail-beta-8300.apk"), "apk");
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url= at=dns status=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; -w) shift; status=$1 ;; --resolve) shift; at=\${1##*:} ;; https://*) url=$1 ;; esac
  shift
done
kind=get; [ -z "$upload" ] || kind=put; [ -z "$status" ] || kind=look
echo "$at $url $kind" >> "$FAKE_LOG"
case "$url" in */client/v4/accounts)
  [ "$at" = dns ] || exit 28
  echo '{"result":[{"id":"0123456789abcdef0123456789abcdef"}]}'; exit 0 ;;
esac
[ "$at" = "104.19.193.176" ] || exit 28
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$status" ]; then printf 404; exit 0; fi
[ -n "$upload" ] && cp "$upload" "$object"
`);
  chmodSync(join(bin, "curl"), 0o755);
  const flipRes = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", join(flip, "made")], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "",
      STILLFAIL_DIRECT_DNS: "223.5.5.5", FAKE_BUCKET: flipBucket, FAKE_LOG: flipLog },
  });
  assert.equal(flipRes.status, 0, flipRes.stderr);
  assert.equal(readFileSync(join(flipBucket, "android_stillfail-beta-8300.apk"), "utf8"), "apk");
  const flipCalls = readFileSync(flipLog, "utf8").trim().split("\n").map((line) => line.split(" "));
  assert.deepEqual(
    flipCalls.filter(([, url]) => url!.endsWith("/client/v4/accounts")).map(([at]) => at),
    ["104.19.192.176", "104.19.193.176", "dns"],
    "/accounts probes direct IPs then succeeds on dns",
  );
  assert.deepEqual(
    flipCalls.filter(([, url, kind]) => url!.includes("/objects/") && kind === "put").map(([at]) => at),
    ["dns", "104.19.192.176", "104.19.193.176"],
    "upload prefers dns first, then still falls back to direct IPs and succeeds on the second direct IP",
  );
});

// The account is asked again by each try while it was not found: one start without Cloudflare's API no longer leaves
// every try to wrangler.
test("a put whose start could not ask the account asks it again on its next tries", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-account-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin"), bucket = join(tmp, "bucket"), log = join(tmp, "log");
  mkdirSync(bin);
  mkdirSync(bucket);
  mkdirSync(join(tmp, "made/android"), { recursive: true });
  writeFileSync(join(tmp, "made/android/stillfail-beta-8300.apk"), "apk");
  fakeApi(bin);
  // (the start's call and the first try's fail, the second try's answers)
  const result = spawnSync("sh", [join(root, "scripts/release-put.sh"), "--files", join(tmp, "made")], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, FAKE_LOG: log, FAKE_ACCOUNTS_AT: "3" },
  });
  assert.equal(result.status, 0, result.stderr);
  // (the first try's look at what the bucket holds, before its put, is what found no account)
  assert.match(result.stderr, /could not tell what the bucket holds as android\/stillfail-beta-8300\.apk \(try 1\)/);
  assert.doesNotMatch(result.stderr, /try 2/);
  assert.match(result.stdout, /uploaded android\/stillfail-beta-8300\.apk \(.*, api\)/);
  assert.equal(readFileSync(join(bucket, "android_stillfail-beta-8300.apk"), "utf8"), "apk");
  assert.equal(readFileSync(`${log}.accounts`, "utf8").trim(), "3");
});

// When STILLFAIL_STAGED_LIST is set, release-put.sh records staged keys instead of deleting them inline so a partial
// put (e.g. desktop-build failed on attempt 1) leaves both staged files and handover tars available for a `--failed`
// rerun of put, and a final `--drop` removes them all once every sibling release job succeeds.
test("STILLFAIL_STAGED_LIST defers staged deletion so a rerun of put still takes staged files back before final --drop", (t) => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "release-staged-list-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const bin = join(tmp, "bin");
  const bucket = join(tmp, "bucket");
  mkdirSync(bin);
  mkdirSync(bucket);
  writeFileSync(join(bin, "curl"), `#!/bin/sh
out= upload= method=GET url=
while [ "$#" -gt 0 ]; do
  case "$1" in -o) shift; out=$1 ;; -T) shift; upload=$1 ;; -X) shift; method=$1 ;; https://*) url=$1 ;; esac
  shift
done
object="$FAKE_BUCKET/$(printf %s "\${url#*/objects/}" | tr / _)"
if [ -n "$upload" ]; then cp "$upload" "$object"
elif [ "$method" = DELETE ]; then rm "$object"
elif [ -n "$out" ]; then [ -f "$object" ] || exit 22; cp "$object" "$out"
fi
`);
  writeFileSync(join(bin, "pnpm"), "#!/bin/sh\nexit 1\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["curl", "pnpm", "sleep"]) chmodSync(join(bin, name), 0o755);
  const run = (extraEnv: Record<string, string>, ...args: string[]) => spawnSync("sh", [join(root, "scripts/release-put.sh"), ...args], {
    cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: "fake", CLOUDFLARE_ACCOUNT_ID: "fake",
      STILLFAIL_DIRECT_DNS: "", FAKE_BUCKET: bucket, ...extraEnv },
  });

  const made = join(tmp, "made");
  mkdirSync(join(made, "beta"), { recursive: true });
  writeFileSync(join(made, "beta/stillfail-station-linux-x64.tar.gz"), "archive");
  writeFileSync(join(made, "station-beta.json"), '{"build":1}');

  let result = run({}, "--stage", made);
  assert.equal(result.status, 0, result.stderr);
  const stagedKey = readFileSync(join(made, "beta/stillfail-station-linux-x64.tar.gz.staged"), "utf8").trim();
  result = run({}, "--hand", made);
  assert.equal(result.status, 0, result.stderr);
  const handKey = result.stdout.trim().split("\n").at(-1)!;

  // Attempt 1 (partial release): STILLFAIL_STAGED_LIST defers staged deletion; caller skips --drop.
  const list1 = join(tmp, "staged-keys-1");
  const dir1 = join(tmp, "attempt-1");
  result = run({}, "--unhand", dir1, handKey);
  assert.equal(result.status, 0, result.stderr);
  result = run({ STILLFAIL_STAGED_LIST: list1 }, dir1);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(bucket, "beta_stillfail-station-linux-x64.tar.gz"), "utf8"), "archive");
  assert.equal(readFileSync(join(bucket, "station-beta.json"), "utf8"), '{"build":1}');
  assert.equal(readFileSync(list1, "utf8").trim(), stagedKey);
  assert.equal(existsSync(join(bucket, stagedKey.replaceAll("/", "_"))), true, "staged archive kept for rerun");
  assert.equal(existsSync(join(bucket, handKey.replaceAll("/", "_"))), true, "handover tar kept for rerun");

  // Attempt 2 (--failed rerun): unhand and release-put both still succeed without 404, including multiple directories
  // appended into the same STILLFAIL_STAGED_LIST, and a directory with no staged files creates no list file.
  const plainDir = join(tmp, "plain");
  mkdirSync(plainDir);
  writeFileSync(join(plainDir, "station.json"), '{"build":2}');
  const emptyList = join(tmp, "empty-staged-keys");
  result = run({ STILLFAIL_STAGED_LIST: emptyList }, plainDir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(emptyList), false, "no staged files creates no list file");

  const extra = join(tmp, "extra");
  mkdirSync(join(extra, "beta"), { recursive: true });
  writeFileSync(join(extra, "beta/stillfail-station-darwin-arm64.tar.gz"), "mac-archive");
  result = run({}, "--stage", extra);
  assert.equal(result.status, 0, result.stderr);
  const extraStagedKey = readFileSync(join(extra, "beta/stillfail-station-darwin-arm64.tar.gz.staged"), "utf8").trim();

  const list2 = join(tmp, "staged-keys-2");
  const dir2 = join(tmp, "attempt-2");
  result = run({}, "--unhand", dir2, handKey);
  assert.equal(result.status, 0, result.stderr);
  result = run({ STILLFAIL_STAGED_LIST: list2 }, dir2, extra);
  assert.equal(result.status, 0, result.stderr);
  const listedKeys = readFileSync(list2, "utf8").trim().split("\n").filter(Boolean);
  assert.deepEqual(listedKeys, [stagedKey, extraStagedKey]);
  const dropKeys = [handKey, ...listedKeys];
  result = run({}, "--drop", ...dropKeys);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(bucket, stagedKey.replaceAll("/", "_"))), false);
  assert.equal(existsSync(join(bucket, extraStagedKey.replaceAll("/", "_"))), false);
  assert.equal(existsSync(join(bucket, handKey.replaceAll("/", "_"))), false);
});
