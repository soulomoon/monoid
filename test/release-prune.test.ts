import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { baseFile } from "../scripts/release-deltas.ts";
import {
  aheadOf,
  apiWithRetry,
  ciNativePastCutoff,
  deleteDoomed,
  deleteDoomedBulk,
  doomedOf,
  encodeObjectKey,
  issueR2DeleteCredentials,
  listKeys,
  parseDeleteErrors,
  parseMaxSeconds,
  s3DeleteObjectsXml,
  signS3DeleteObjects,
  type Fetch,
} from "../scripts/release-prune.ts";

// What scripts/release-prune.ts deletes of the releases bucket, as a decision on its keys and feeds: the bases of the
// next deltas stay (the installers the feeds' deltas are from, the Windows installers' raw forms with them, the station's archives its
// feeds name), a delta while its feed offers it, and whatever is newer than its feed (a release being put).
const NOW = 1_800_000_000;
const sha = (c: string) => c.repeat(64);
const station = (build: number, archives: Record<string, string>, deltas: Record<string, { file: string; base: string }[]> = {}) => JSON.stringify({
  version: `0.1.${build}`, build, release: Buffer.from(JSON.stringify({ build, builds: Object.fromEntries(Object.entries(archives).map(([p, s]) => [p, { sha256: s }])) })).toString("base64"), deltas,
});

test("installers: the feed's, any newer, and its deltas' bases, stable's as beta's; a raw form with its installer; a delta while offered", () => {
  const mac = (n: number) => `desktop/stillfail-0.1.${n}-arm64-mac.zip`;
  const macDmg = (n: number) => `desktop/stillfail-0.1.${n}-arm64-mac.dmg`;
  const win = (n: number) => `desktop/stillfail-beta-0.1.${n}-x64-win.exe`;
  const keys = [
    ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => [mac(n), `${mac(n)}.blockmap`, macDmg(n)]),
    macDmg(8),
    `${mac(7)}.from-6.delta`, `${mac(7)}.from-5.delta`, `${mac(6)}.from-5.delta`, `${mac(8)}.from-7.delta`, mac(8),
    ...[3, 4, 5, 6, 7, 8, 9].flatMap((n) => [win(n), `${win(n)}.raw.zst`, `${win(n)}.sig`]),
    `${win(9)}.from-8.delta`,
    "linux/stillfail-mbui-1-x64-linux.tar.gz", "linux/stillfail-mbui-2-x64-linux.tar.gz", "linux/stillfail-mbui-3-x64-linux.tar.gz",
    "linux/stillfail-mbui-4-x64-linux.tar.gz", "linux/stillfail-mbui-5-x64-linux.tar.gz", "linux/stillfail-mbui-6-x64-linux.tar.gz",
    "linux/stillfail-mbui-6-x64-linux.tar.gz.from-5.delta", "linux/stillfail-mbui-6-arm64-linux.tar.gz",
  ];
  const feeds = {
    "mac/latest.json": JSON.stringify({ versionCode: 7, file: mac(7), dmg: macDmg(7), deltas: [{ from: 6, file: `${mac(7)}.from-6.delta` }] }),
    "desktop/stillfail-mac.yml": `version: 0.1.7\nfiles:\n  - url: stillfail-0.1.7-arm64-mac.zip\npath: stillfail-0.1.7-arm64-mac.zip\n`,
    "win/beta/latest.json": JSON.stringify({ versionCode: 9, file: win(9), signed: { release: "eyJ/a2luZCI6+IndpbiJ9" }, deltas: [{ from: 8, file: `${win(9)}.from-8.delta` }] }),
    "linux/mbui/latest.json": JSON.stringify({ versionCode: 6, file: "linux/stillfail-mbui-6-x64-linux.tar.gz", deltas: [{ from: 5, file: "linux/stillfail-mbui-6-x64-linux.tar.gz.from-5.delta" }] }),
  };
  const doomed = new Set(doomedOf(keys, feeds, null, NOW));
  // stable: 8 being put, 7 named, 6 its base stay, 5..1 go; their blockmaps all stay
  for (const n of [8, 7, 6]) assert.ok(!doomed.has(mac(n)), mac(n));
  for (const n of [5, 4, 3, 2, 1]) assert.ok(doomed.has(mac(n)), mac(n));
  // DMG: 8 being put and 7 named stay; older DMGs (6..1) go (no delta bases on DMG)
  for (const n of [8, 7]) assert.ok(!doomed.has(macDmg(n)), macDmg(n));
  for (const n of [6, 5, 4, 3, 2, 1]) assert.ok(doomed.has(macDmg(n)), macDmg(n));
  for (const n of [1, 2, 7]) assert.ok(!doomed.has(`${mac(n)}.blockmap`));
  // deltas: the offered one stays, one to 7 not offered goes, one to 6 (older than the feed) goes; 8's (being put) stays
  assert.ok(!doomed.has(`${mac(7)}.from-6.delta`));
  assert.ok(doomed.has(`${mac(7)}.from-5.delta`));
  assert.ok(doomed.has(`${mac(6)}.from-5.delta`));
  assert.ok(!doomed.has(`${mac(8)}.from-7.delta`) && !doomed.has(mac(8)));
  // a beta's installers: 9 and its base 8 stay with their raw forms, 7..3 go with theirs; .sig as blockmaps (30)
  for (const n of [9, 8]) assert.ok(!doomed.has(win(n)) && !doomed.has(`${win(n)}.raw.zst`), win(n));
  for (const n of [7, 6, 5, 4, 3]) assert.ok(doomed.has(win(n)) && doomed.has(`${win(n)}.raw.zst`), win(n));
  assert.ok(!doomed.has(`${win(3)}.sig`));
  assert.ok(!doomed.has(`${win(9)}.from-8.delta`));
  // Linux's as the others', each machine's by itself (arm64's has no feed here: nothing of it goes)
  for (const n of [1, 2, 3, 4]) assert.ok(doomed.has(`linux/stillfail-mbui-${n}-x64-linux.tar.gz`), String(n));
  assert.ok(!doomed.has("linux/stillfail-mbui-5-x64-linux.tar.gz"));
  assert.ok(!doomed.has("linux/stillfail-mbui-6-x64-linux.tar.gz.from-5.delta"));
  assert.ok(!doomed.has("linux/stillfail-mbui-6-arm64-linux.tar.gz"));
});

test("Android beta as seen on production: the feed's base stays, APKs of runs that never were a feed go", () => {
  const apk = (n: number) => `android/stillfail-beta-${n}.apk`;
  const keys = [8358, 8360, 8365, 8367, 8370, 8372, 8375, 99999].map(apk);
  const feeds = { "android/beta/latest.json": JSON.stringify({ versionCode: 8367, file: apk(8367), deltas: [{ from: 8360, file: `${apk(8367)}.from-8360.delta` }] }) };
  // (8365: put by a run later cancelled; 8370.. 99999: newer than the feed, put before theirs or never to be one)
  assert.deepEqual(doomedOf(keys, feeds, null, NOW), [apk(8358), apk(8365)]);
  assert.deepEqual(aheadOf(keys, feeds), [8370, 8372, 8375, 99999].map(apk));
});

test("ten bases all stay, an eleventh older installer goes; a feed without deltas keeps none older", () => {
  const apk = (n: number) => `android/stillfail-beta-${n}.apk`;
  const keys = Array.from({ length: 12 }, (_, i) => apk(100 + i));
  const from = Array.from({ length: 10 }, (_, i) => 110 - i);
  const feeds = { "android/beta/latest.json": JSON.stringify({ versionCode: 111, file: apk(111), deltas: from.map((n) => ({ from: n, file: `${apk(111)}.from-${n}.delta` })) }) };
  assert.deepEqual(doomedOf(keys, feeds, null, NOW), [apk(100)]);
  const none = { "android/beta/latest.json": JSON.stringify({ versionCode: 111, file: apk(111) }) };
  assert.deepEqual(doomedOf(keys, none, null, NOW), keys.slice(0, 11));
  // (a feed not read as JSON: no bases either)
  assert.deepEqual(doomedOf(keys, { "android/beta/latest.json": `{"versionCode": 111, "file": "${apk(111)}", ` }, null, NOW), keys.slice(0, 11));
});

test("desktop: the base's build is swapped inside 0.1.N; the yml feed naming the same zip changes nothing", () => {
  const zip = (n: number) => `desktop/stillfail-beta-0.1.${n}-arm64-mac.zip`;
  assert.equal(baseFile(zip(9), 9, 8), zip(8));
  const keys = [6, 7, 8, 9].map(zip);
  const json = { "mac/beta/latest.json": JSON.stringify({ versionCode: 9, file: zip(9), deltas: [{ from: 8, file: `${zip(9)}.from-8.delta` }, { from: 7, file: `${zip(9)}.from-7.delta` }] }) };
  assert.deepEqual(doomedOf(keys, json, null, NOW), [zip(6)]);
  const yml = { ...json, "desktop/stillfail-beta-mac.yml": `version: 0.1.9\nfiles:\n  - url: stillfail-beta-0.1.9-arm64-mac.zip\npath: stillfail-beta-0.1.9-arm64-mac.zip\n` };
  assert.deepEqual(doomedOf(keys, yml, null, NOW), [zip(6)]);
});

test("Windows: a base's exe and its raw form stay together, a non-base's go together", () => {
  const exe = (n: number) => `win/stillfail-mbui-${n}-x64-win.exe`;
  const keys = [3, 4, 5].flatMap((n) => [exe(n), `${exe(n)}.raw.zst`]);
  const feeds = { "win/mbui/latest.json": JSON.stringify({ versionCode: 5, file: exe(5), deltas: [{ from: 4, file: `${exe(5)}.from-4.delta` }] }) };
  assert.deepEqual(doomedOf(keys, feeds, null, NOW), [exe(3), `${exe(3)}.raw.zst`]);
});

test("Windows on ARM64: its installers go by its own feeds, never by x64's beside them", () => {
  const x64 = (n: number) => `desktop/stillfail-beta-0.1.${n}-x64-win.exe`;
  const arm = (n: number) => `desktop/stillfail-beta-0.1.${n}-arm64-win.exe`;
  const mbui = (n: number) => `win/stillfail-mbui-${n}-arm64-win.exe`;
  const keys = [3, 4, 5, 6].flatMap((n) => [x64(n), arm(n), `${arm(n)}.raw.zst`, `${arm(n)}.sig`, mbui(n)]);
  const feeds = {
    "win/beta/latest.json": JSON.stringify({ versionCode: 6, file: x64(6) }),
    "win-arm64/beta/latest.json": JSON.stringify({ versionCode: 5, file: arm(5), deltas: [{ from: 4, file: `${arm(5)}.from-4.delta` }] }),
    "win-arm64/mbui/latest.json": JSON.stringify({ versionCode: 4, file: mbui(4) }),
  };
  const doomed = doomedOf(keys, feeds, null, NOW);
  // ARM64's: its feed's build, its base and what is newer stay (the .sigs are a beta's, 30 kept); x64's older ones go
  for (const n of [4, 5, 6]) assert.ok(!doomed.includes(arm(n)) && !doomed.includes(`${arm(n)}.raw.zst`), arm(n));
  assert.ok(doomed.includes(arm(3)) && doomed.includes(`${arm(3)}.raw.zst`));
  assert.deepEqual([3, 4, 5, 6].filter((n) => doomed.includes(x64(n))), [3, 4, 5]);
  assert.deepEqual([3, 4, 5, 6].filter((n) => doomed.includes(mbui(n))), [3]);
});

test("the station's own archives: while their channel's feed names them, as its build or a base, or are newer", () => {
  const a = (ch: string, build: number, s: string, p = "linux-x64") => `station/archive/${ch}/${build}-${sha(s)}-${p}.tar.gz`;
  const d = (ch: string, build: number, s: string, from: number, base: string) => `station/archive/${ch}/${build}-${sha(s)}-linux-x64.from-${from}-${sha(base).slice(0, 16)}.delta`;
  const keys = [
    a("beta", 10, "a"), a("beta", 9, "b"), a("beta", 8, "c"), a("beta", 7, "d"), a("beta", 11, "e"),
    d("beta", 10, "a", 9, "b"), d("beta", 10, "a", 8, "c"), d("beta", 9, "b", 8, "c"), d("beta", 11, "e", 10, "a"),
    a("stable", 5, "f"), a("stable", 4, "g"), a("stable", 3, "h"),
    "beta/stillfail-station-linux-x64.tar.gz", "stillfail-station-linux-x64.tar.gz", "station-beta.json",
  ];
  const feeds = {
    "station-beta.json": station(10, { "linux-x64": sha("a") }, { "linux-x64": [{ file: d("beta", 10, "a", 9, "b"), base: sha("b") }] }),
    // (the stable channel's feed: none yet, so nothing of its goes)
  };
  const doomed = new Set(doomedOf(keys, feeds, null, NOW));
  assert.ok(!doomed.has(a("beta", 10, "a")), "its build");
  assert.ok(!doomed.has(a("beta", 9, "b")), "a base of its delta");
  assert.ok(doomed.has(a("beta", 8, "c")) && doomed.has(a("beta", 7, "d")), "named by nothing");
  assert.ok(!doomed.has(a("beta", 11, "e")) && !doomed.has(d("beta", 11, "e", 10, "a")), "being put");
  assert.ok(!doomed.has(d("beta", 10, "a", 9, "b")), "offered");
  assert.ok(doomed.has(d("beta", 10, "a", 8, "c")) && doomed.has(d("beta", 9, "b", 8, "c")), "not offered");
  for (const k of [a("stable", 5, "f"), a("stable", 3, "h"), "beta/stillfail-station-linux-x64.tar.gz", "stillfail-station-linux-x64.tar.gz", "station-beta.json"]) assert.ok(!doomed.has(k), k);
});

test("the station's archives a station may go back to stay, by their signed words in the feed's earlier", () => {
  const a = (build: number, s: string, p = "linux-x64") => `station/archive/beta/${build}-${sha(s)}-${p}.tar.gz`;
  const words = (build: number, builds: Record<string, string>) =>
    ({ release: Buffer.from(JSON.stringify({ build, builds: Object.fromEntries(Object.entries(builds).map(([p, s]) => [p, { sha256: s }])) })).toString("base64") });
  const keys = [a(10, "a"), a(9, "b"), a(9, "b", "darwin-arm64"), a(8, "c"), a(7, "d")];
  const feed = { ...JSON.parse(station(10, { "linux-x64": sha("a") })), earlier: [words(9, { "linux-x64": sha("b"), "darwin-arm64": sha("b") }), words(8, { "linux-x64": sha("c") }), { release: "not words" }] };
  const doomed = new Set(doomedOf(keys, { "station-beta.json": JSON.stringify(feed) }, null, NOW));
  for (const k of [a(10, "a"), a(9, "b"), a(9, "b", "darwin-arm64"), a(8, "c")]) assert.ok(!doomed.has(k), k);
  assert.ok(doomed.has(a(7, "d")), "named by nothing");
});

test("staged files after two days; the web archives as before", () => {
  const keys = [`staged/${NOW - 3 * 86400}-abc/x.tar.gz`, `staged/${NOW - 3600}-def/x.tar.gz`, ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `desktop/web/stillfail-beta-web-0.1.${n}.tar.gz`)];
  const doomed = doomedOf(keys, {}, 8, NOW);
  assert.deepEqual(doomed, [`staged/${NOW - 3 * 86400}-abc/x.tar.gz`, "desktop/web/stillfail-beta-web-0.1.3.tar.gz", "desktop/web/stillfail-beta-web-0.1.2.tar.gz", "desktop/web/stillfail-beta-web-0.1.1.tar.gz"].sort((x, y) => keys.indexOf(x) - keys.indexOf(y)));
});

test("native CI chunks expire with their seven-day receipts", () => {
  const keys = [6, 8].map((days) => `staged/ci-natives/${NOW - days * 86400}-abc/chunk`);
  assert.deepEqual(doomedOf(keys, {}, null, NOW), [keys[1]]);
});

test("CI archive cleanup only deletes expired keys within the CI prefix", () => {
  const mock = `
    import assert from "node:assert/strict";
    Date.now = () => ${NOW} * 1_000;
    const expired = "staged/ci-natives/1700000000-commit/chunk";
    const objects = "/client/v4/accounts/company-test/r2/buckets/stillfail-releases/objects";
    const calls = [];
    globalThis.fetch = async (at, init) => {
      const url = new URL(at);
      assert.equal(url.origin, "https://api.cloudflare.com");
      calls.push(init.method ?? "GET");
      if (init.method === "DELETE") {
        assert.equal(url.pathname, objects + "/" + expired);
        return new Response(null, { status: 204 });
      }
      assert.equal(url.pathname, objects);
      assert.equal(url.searchParams.get("prefix"), "staged/ci-natives/");
      return Response.json({ result: [
        { key: expired }, { key: "android/latest.json" },
        { key: "staged/1700000000-commit/file" }, { key: "staged/ci-natives/${NOW}-commit/chunk" },
      ] });
    };
    process.once("beforeExit", () => assert.deepEqual(calls, ["GET", "DELETE"]));
  `;
  const script = fileURLToPath(new URL("../scripts/release-prune.ts", import.meta.url));
  const run = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(mock), script, "--ci-natives-only"], {
    encoding: "utf8", env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: "company-test", CLOUDFLARE_API_TOKEN: "test" }, timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /deleted 1/);
});

test("an Android release's symbols: older than 30 days by when the bucket says they were put go, nothing else by it", () => {
  const sym = (n: number) => `symbols/android/stillfail-beta-${n}.syms.xz`;
  const apk = (n: number) => `android/stillfail-beta-${n}.apk`;
  const keys = [sym(1), sym(2), sym(3), sym(4), ...[1, 2, 3, 4, 5, 6, 7].map(apk), `staged/${NOW - 3600}-abc/x.tar.gz`, "stillfail-station-linux-x64.tar.gz"];
  const feeds = { "android/beta/latest.json": JSON.stringify({ versionCode: 7, file: apk(7) }) };
  const day = 86400;
  // (sym(4): no time read of it)
  const putAt = new Map([[sym(1), NOW - 31 * day], [sym(2), NOW - 29 * day], [sym(3), NaN]]);
  const doomed = new Set(doomedOf(keys, feeds, null, NOW, putAt));
  assert.ok(doomed.has(sym(1)), "older than 30 days");
  assert.ok(!doomed.has(sym(2)), "younger");
  assert.ok(!doomed.has(sym(3)) && !doomed.has(sym(4)), "no time");
  // every other key's fate as without the times, however old they say it is
  const old = new Map(keys.map((k) => [k, NOW - 365 * day]));
  const others = (d: string[]) => d.filter((k) => !k.startsWith("symbols/"));
  assert.deepEqual(others(doomedOf(keys, feeds, null, NOW, old)), others(doomedOf(keys, feeds, null, NOW)));
  assert.deepEqual(others([...doomed]), [1, 2, 3, 4, 5, 6].map(apk));
  assert.deepEqual(doomedOf(keys, feeds, null, NOW).filter((k) => k.startsWith("symbols/")), [], "none goes without times");
});

test("the station's readers and opt-in Pion station in the prebuilt store: older than 14 days by when they were put go; the store's other parts never", () => {
  const reader = (platform: string, c: string) => `natives/reader-${platform}-${c.repeat(24)}.tar.gz`;
  const pionReader = (platform: string, c: string) => `natives/pion-reader-${platform}-${c.repeat(24)}.tar.gz`;
  const stationPion = (platform: string, c: string) => `natives/station-pion-${platform}-${c.repeat(24)}.tar.gz`;
  const day = 86400;
  const old = [
    reader("darwin-arm64", "a"), reader("linux-x64", "b"), reader("linux-arm64", "c"), reader("win32-x64", "d"),
    pionReader("darwin-arm64", "1"), pionReader("linux-x64", "2"), pionReader("linux-arm64", "3"), pionReader("win32-x64", "4"),
    stationPion("darwin-arm64", "5"), stationPion("linux-x64", "6"), stationPion("linux-arm64", "7"), stationPion("win32-x64", "8"),
  ];
  const young = reader("linux-x64", "e"), youngPion = pionReader("linux-x64", "7"), youngStationPion = stationPion("linux-x64", "9");
  const exact14dStationPion = stationPion("darwin-arm64", "a");
  const untimed = reader("win32-x64", "f"), untimedPion = pionReader("win32-x64", "8"), untimedStationPion = stationPion("win32-x64", "b");
  const unread = reader("darwin-arm64", "0"), unreadPion = pionReader("darwin-arm64", "9"), unreadStationPion = stationPion("darwin-arm64", "c");
  const others = [
    `natives/shell-win32-x64-${"1".repeat(24)}.tar.gz`, `natives/shell-apple-station-darwin-arm64-${"d".repeat(24)}.tar.gz`,
    `natives/engine-win32-x64-${"2".repeat(24)}.tar.gz`,
    `natives/ghostty-vt-linux-x64-${"3".repeat(24)}.tar.gz`, `natives/pion-harness-linux-x64-${"4".repeat(24)}.tar.gz`,
    `natives/reader-android-arm64-${"5".repeat(24)}.tar.gz`, `natives/reader-linux-x64-${"6".repeat(12)}.tar.gz`,
    `natives/pion-reader-android-arm64-${"a".repeat(24)}.tar.gz`, `natives/pion-reader-linux-x64-${"b".repeat(12)}.tar.gz`,
    `natives/station-pion-android-arm64-${"e".repeat(24)}.tar.gz`, `natives/station-pion-linux-x64-${"f".repeat(12)}.tar.gz`,
  ];
  const keys = [
    ...old,
    young, youngPion, youngStationPion, exact14dStationPion,
    untimed, untimedPion, untimedStationPion,
    unread, unreadPion, unreadStationPion,
    ...others,
  ];
  const putAt = new Map<string, number>([...old, ...others].map((k) => [k, NOW - 15 * day]));
  putAt.set(young, NOW - 13 * day);
  putAt.set(youngPion, NOW - 13 * day);
  putAt.set(youngStationPion, NOW - 13 * day);
  putAt.set(exact14dStationPion, NOW - 14 * day);
  putAt.set(unread, NaN);
  putAt.set(unreadPion, NaN);
  putAt.set(unreadStationPion, NaN);
  assert.deepEqual(doomedOf(keys, {}, null, NOW, putAt), old);
  assert.deepEqual(doomedOf(keys, {}, null, NOW), [], "none goes without times");
});

// Asking Cloudflare's API: a fetch that answers from a script, and a sleep that only writes down how long it was asked.
const scripted = (answers: (Response | Error)[]) => {
  const urls: string[] = [];
  const fetchFn: Fetch = async (url) => {
    urls.push(url);
    const next = answers.shift();
    if (next === undefined) throw new Error("asked once too often");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchFn, urls };
};
const sleeper = () => {
  const slept: number[] = [];
  return { slept, sleep: async (ms: number) => { slept.push(ms); } };
};

test("an object's key: each segment escaped, its slashes kept", () => {
  assert.equal(encodeObjectKey("desktop/stillfail-0.1.7-arm64-mac.zip"), "desktop/stillfail-0.1.7-arm64-mac.zip");
  assert.equal(encodeObjectKey("staged/1-abc/a b#c?.tar.gz"), "staged/1-abc/a%20b%23c%3F.tar.gz");
  assert.equal(encodeObjectKey("symbols/android/x+y%z"), "symbols/android/x%2By%25z");
});

test("the API: a reset connection and a 429 are asked again, the 429 after its Retry-After held to 1..15 s", async () => {
  const reset = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const { fetchFn, urls } = scripted([reset, new Response("slow down", { status: 429, headers: { "Retry-After": "2" } }), new Response("ok")]);
  const { slept, sleep } = sleeper();
  const response = await apiWithRetry(fetchFn, sleep, "t", "/x");
  assert.equal(await response.text(), "ok");
  assert.deepEqual(slept, [5_000, 2_000]);
  assert.equal(urls.length, 3);
  for (const [header, ms] of [["60", 15_000], ["0", 1_000], [null, 5_000], ["Wed, 21 Oct 2026 07:28:00 GMT", 5_000]] as const) {
    const { fetchFn } = scripted([new Response("", { status: 429, headers: header === null ? {} : { "Retry-After": header } }), new Response("ok")]);
    const s = sleeper();
    await apiWithRetry(fetchFn, s.sleep, "t", "/x");
    assert.deepEqual(s.slept, [ms], String(header));
  }
});

test("the API: the third answer is returned as it is, the third throw thrown; a 404 is not asked again", async () => {
  const five = () => new Response("", { status: 500 });
  const a = scripted([five(), five(), five()]);
  assert.equal((await apiWithRetry(a.fetchFn, sleeper().sleep, "t", "/x")).status, 500);
  assert.equal(a.urls.length, 3);
  const b = scripted([new Error("reset"), new Error("reset"), new Error("reset 3")]);
  await assert.rejects(apiWithRetry(b.fetchFn, sleeper().sleep, "t", "/x"), /reset 3/);
  const c = scripted([new Response("", { status: 404 })]);
  assert.equal((await apiWithRetry(c.fetchFn, sleeper().sleep, "t", "/x")).status, 404);
  assert.equal(c.urls.length, 1);
});

test("deleting: a key that will not go is said and left for the next prune, the others deleted, nothing thrown", async () => {
  const keys = Array.from({ length: 10 }, (_, i) => `android/stillfail-beta-${i}.apk`);
  const lines: string[] = [];
  const asked: string[] = [];
  const result = await deleteDoomed(keys, async (key) => {
    asked.push(key);
    if (key === keys[2]) return new Response("", { status: 500 });
    if (key === keys[9]) throw new Error("other side closed");
    return new Response(null, { status: key === keys[5] ? 404 : 204 });
  }, (line) => lines.push(line));
  assert.deepEqual(result, { deleted: 8, left: 2, stoppedByBudget: false });
  assert.deepEqual(asked.sort(), [...keys].sort());
  assert.deepEqual(lines, [
    `deleting ${keys[2]} failed (500): the next prune deletes it`,
    `deleting ${keys[9]} failed (other side closed): the next prune deletes it`,
  ]);
});

test("ciNativePastCutoff and listKeys: stops paginating once lexicographical 10-digit receipts reach the 7-day cutoff or time budget", async () => {
  const now = 1_800_000_000;
  const cutoff = now - 7 * 86400;
  assert.equal(ciNativePastCutoff(`staged/ci-natives/${cutoff - 1}-abc/u1`, now), false);
  assert.equal(ciNativePastCutoff(`staged/ci-natives/${cutoff}-abc/u2`, now), true);
  assert.equal(ciNativePastCutoff(`staged/ci-natives/${cutoff + 5}-abc/u3`, now), true);
  assert.equal(ciNativePastCutoff("staged/ci-natives/not-a-timestamp/u4", now), false);
  assert.equal(ciNativePastCutoff(`staged/ci-natives/${cutoff}-abc/u2`, 500_000_000), false);

  const cursors: string[] = [];
  const pages = await listKeys(
    async (cursor) => {
      cursors.push(cursor);
      if (cursor === "") {
        return {
          result: [
            { key: `staged/ci-natives/${cutoff - 10}-a/1` },
            { key: `staged/ci-natives/${cutoff - 2}-a/2` },
          ],
          result_info: { cursor: "p2", is_truncated: true },
        };
      }
      if (cursor === "p2") {
        return {
          result: [
            { key: `staged/ci-natives/${cutoff - 1}-a/3` },
            { key: `staged/ci-natives/${cutoff}-a/4` },
            { key: `staged/ci-natives/${cutoff + 1}-a/5` },
          ],
          result_info: { cursor: "p3", is_truncated: true },
        };
      }
      throw new Error("should not fetch page 3 after reaching cutoff");
    },
    { stopAt: (key) => ciNativePastCutoff(key, now) },
  );
  assert.deepEqual(cursors, ["", "p2"]);
  assert.equal(pages.truncatedByBudget, false);
  assert.deepEqual(pages.keys, [
    `staged/ci-natives/${cutoff - 10}-a/1`,
    `staged/ci-natives/${cutoff - 2}-a/2`,
    `staged/ci-natives/${cutoff - 1}-a/3`,
  ]);

  let clock = 0;
  const budgeted = await listKeys(
    async (cursor) => {
      clock += 60_000;
      return { result: [{ key: `k-${cursor || "0"}` }], result_info: { cursor: "next", is_truncated: true } };
    },
    { deadlineMs: 50_000, nowMs: () => clock },
  );
  assert.equal(budgeted.truncatedByBudget, true);
  assert.deepEqual(budgeted.keys, ["k-0"]);

  // A mid-request timeout on page 2 once past deadline preserves page 1's keys for deletion.
  let clock2 = 0;
  const abortedMidPage = await listKeys(
    async (cursor) => {
      if (cursor === "") {
        clock2 = 40_000;
        return { result: [{ key: "k-page1" }], result_info: { cursor: "p2", is_truncated: true } };
      }
      clock2 = 55_000;
      throw new Error("The operation was aborted due to timeout");
    },
    { deadlineMs: 50_000, nowMs: () => clock2 },
  );
  assert.equal(abortedMidPage.truncatedByBudget, true);
  assert.deepEqual(abortedMidPage.keys, ["k-page1"]);
});

test("S3 DeleteObjects XML, error parsing, and SigV4 signing match independently cross-verified S3Client vector", () => {
  const xml = s3DeleteObjectsXml(["staged/ci-natives/1-a/k1", "weird/<&>\"'key"]);
  assert.equal(
    xml,
    '<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2003-03-15/"><Quiet>true</Quiet><Object><Key>staged/ci-natives/1-a/k1</Key></Object><Object><Key>weird/&lt;&amp;&gt;&quot;&apos;key</Key></Object></Delete>',
  );
  assert.deepEqual(parseDeleteErrors('<?xml version="1.0"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2003-03-15/"/>'), []);
  assert.deepEqual(
    parseDeleteErrors('<DeleteResult><Error><Key>a&amp;b</Key><Code>AccessDenied</Code><Message>no</Message></Error></DeleteResult>'),
    [{ key: "a&b", code: "AccessDenied", message: "no" }],
  );
  assert.equal(parseDeleteErrors("<html>502 Bad Gateway</html>"), null);

  const account = "0123456789abcdef0123456789abcdef";
  const creds = { accessKeyId: "AK_TEST", secretAccessKey: "SK_TEST", sessionToken: "TOK_TEST" };
  const signed = signS3DeleteObjects(creds, account, "stillfail-releases", xml, new Date("2026-12-08T03:30:00.000Z"));
  assert.equal(signed.url, `https://${account}.r2.cloudflarestorage.com/stillfail-releases?delete`);
  // Hardcoded golden hashes/signature cross-verified byte-for-byte against station/src/replica/s3.ts S3Client.signRequest
  // (forcePathStyle: true, region: "auto", POST /stillfail-releases?delete=).
  assert.equal(signed.headers["content-md5"], "Q27yVIBNW8e8qimIimgC4Q==");
  assert.equal(signed.headers["x-amz-content-sha256"], "c52c095ed5d7b9dd3575330bb626f47f1733a18d2a1946046faf67ade713feb4");
  assert.equal(signed.headers["x-amz-date"], "20261208T033000Z");
  assert.equal(signed.headers["x-amz-security-token"], "TOK_TEST");
  assert.equal(
    signed.headers.authorization,
    "AWS4-HMAC-SHA256 Credential=AK_TEST/20261208/auto/s3/aws4_request, SignedHeaders=content-md5;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=cd6afd8f52fa7580caaa0e765941b827ffade6cd25f1e048fb49bb8d16610201",
  );
});

test("issueR2DeleteCredentials: refuses empty prefixes, prefers delete-only actions, and falls back to object-read-write on 400", async () => {
  const account = "0123456789abcdef0123456789abcdef";
  const parentId = "abcdef0123456789abcdef0123456789";
  assert.equal(
    await issueR2DeleteCredentials(async () => { throw new Error("must not call fetch"); }, "tok", account, "stillfail-releases", []),
    null,
  );
  const bodies: Record<string, unknown>[] = [];
  const warns: string[] = [];
  const fetchFn: Fetch = async (url, init) => {
    if (url.endsWith(`/accounts/${account}/tokens/verify`)) {
      return new Response(JSON.stringify({ success: true, result: { id: parentId, status: "active" } }), { status: 200 });
    }
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length === 1) return new Response(JSON.stringify({ success: false }), { status: 400 });
    return new Response(JSON.stringify({
      success: true,
      result: { accessKeyId: "ak", secretAccessKey: "sk", sessionToken: "st" },
    }), { status: 200 });
  };
  const issued = await issueR2DeleteCredentials(fetchFn, "tok", account, "stillfail-releases", ["staged/ci-natives/"], "actions-first", {
    log: (line) => warns.push(line),
  });
  assert.deepEqual(issued, { creds: { accessKeyId: "ak", secretAccessKey: "sk", sessionToken: "st" }, usedActions: false });
  assert.match(warns[0] ?? "", /HTTP 400/);
  assert.deepEqual(bodies[0], {
    bucket: "stillfail-releases",
    parentAccessKeyId: parentId,
    prefixes: ["staged/ci-natives/"],
    ttlSeconds: 900,
    actions: ["DeleteObject", "DeleteObjects"],
  });
  assert.deepEqual(bodies[1], {
    bucket: "stillfail-releases",
    parentAccessKeyId: parentId,
    prefixes: ["staged/ci-natives/"],
    ttlSeconds: 900,
    permission: "object-read-write",
  });
});

test("deleteDoomedBulk: batches deletes, reports per-key XML errors, logs probe 403 refusal, and respects deadline before probe", async () => {
  const account = "0123456789abcdef0123456789abcdef";
  const creds = { accessKeyId: "ak", secretAccessKey: "sk", sessionToken: "st" };
  const keys = Array.from({ length: 7 }, (_, i) => `staged/ci-natives/1-a/${i}`);

  // Already past deadline before probe: sends 0 requests.
  const expiredBeforeProbe = await deleteDoomedBulk(keys, creds, account, "stillfail-releases", async () => {
    throw new Error("must not call fetch past deadline");
  }, sleeper().sleep, { batchSize: 3, deadlineMs: 1_000, nowMs: () => 1_000 });
  assert.deepEqual(expiredBeforeProbe, { deleted: 0, left: 7, stoppedByBudget: true, fallback: false });

  // Probe 403 immediately requests fallback without issuing further batches and logs HTTP status + XML Code.
  let probeCalls = 0;
  const probeLogs: string[] = [];
  const denied = await deleteDoomedBulk(keys, creds, account, "stillfail-releases", async () => {
    probeCalls++;
    return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
  }, sleeper().sleep, { batchSize: 3, log: (l) => probeLogs.push(l) });
  assert.equal(probeCalls, 1);
  assert.deepEqual(denied, { deleted: 0, left: 7, stoppedByBudget: false, fallback: true });
  assert.deepEqual(probeLogs, ["release-prune: R2 S3 bulk DeleteObjects probe refused (HTTP 403 AccessDenied)"]);

  // Normal batched execution with a partial XML error and a transient 429 retry.
  const lines: string[] = [];
  let seen = 0;
  const s = sleeper();
  const ok = await deleteDoomedBulk(keys, creds, account, "stillfail-releases", async (_url, init) => {
    seen++;
    const body = String(init.body);
    if (seen === 2) return new Response("slow", { status: 429, headers: { "Retry-After": "1" } });
    if (body.includes("/1</Key>")) {
      return new Response(`<DeleteResult><Error><Key>${keys[1]}</Key><Code>InternalError</Code><Message>retry</Message></Error></DeleteResult>`, { status: 200 });
    }
    return new Response("<DeleteResult></DeleteResult>", { status: 200 });
  }, s.sleep, { batchSize: 3, log: (l) => lines.push(l) });
  assert.deepEqual(ok, { deleted: 6, left: 1, stoppedByBudget: false, fallback: false });
  assert.deepEqual(s.slept, [1_000]);
  assert.deepEqual(lines, [`deleting ${keys[1]} failed (InternalError): the next prune deletes it`]);

  // Budget stops before launching remaining batches and counts unstarted keys in `left`.
  let now = 0;
  const budgeted = await deleteDoomedBulk(keys, creds, account, "stillfail-releases", async () => {
    now += 10_000;
    return new Response("<DeleteResult/>", { status: 200 });
  }, sleeper().sleep, { batchSize: 3, deadlineMs: 5_000, nowMs: () => now });
  assert.deepEqual(budgeted, { deleted: 3, left: 4, stoppedByBudget: true, fallback: false });
});

test("deleteDoomed and parseMaxSeconds: respect --max-seconds budget and validate input", async () => {
  assert.equal(parseMaxSeconds(["--ci-natives-only"]), undefined);
  assert.equal(parseMaxSeconds(["--max-seconds", "180"]), 180);
  assert.equal(parseMaxSeconds(["--max-seconds=90"]), 90);
  assert.throws(() => parseMaxSeconds(["--max-seconds", "0"]), /Invalid --max-seconds/);
  assert.throws(() => parseMaxSeconds(["--max-seconds"]), /Invalid --max-seconds/);

  const keys = Array.from({ length: 16 }, (_, i) => `k-${i}`);
  let now = 0;
  const res = await deleteDoomed(keys, async () => {
    now += 2_000;
    return new Response(null, { status: 204 });
  }, () => {}, { deadlineMs: 5_000, nowMs: () => now });
  assert.deepEqual(res, { deleted: 8, left: 8, stoppedByBudget: true });
});

test("CI archive cleanup CLI: stops listing at 7-day cutoff and bulk-deletes via R2 S3 DeleteObjects", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const parentId = "abcdef0123456789abcdef0123456789";
  const mock = `
    import assert from "node:assert/strict";
    Date.now = () => ${NOW} * 1_000;
    const expired = Array.from({ length: 20 }, (_, i) => "staged/ci-natives/" + (1700000000 + i) + "-commit/chunk-" + i);
    const seen = [];
    globalThis.fetch = async (at, init = {}) => {
      const url = new URL(at);
      seen.push((init.method ?? "GET") + " " + url.origin + url.pathname + url.search);
      if (url.origin === "https://api.cloudflare.com" && url.pathname.endsWith("/objects")) {
        assert.equal(url.searchParams.get("cursor"), null, "must stop before requesting page 2");
        return Response.json({
          result: [...expired.map((key) => ({ key })), { key: "staged/ci-natives/${NOW}-commit/fresh" }],
          result_info: { cursor: "page-2", is_truncated: true },
        });
      }
      if (url.pathname.endsWith("/tokens/verify")) {
        return Response.json({ success: true, result: { id: "${parentId}", status: "active" } });
      }
      if (url.pathname.endsWith("/r2/temp-access-credentials")) {
        return Response.json({
          success: true,
          result: { accessKeyId: "ak", secretAccessKey: "sk", sessionToken: "st" },
        });
      }
      if (url.origin === "https://${account}.r2.cloudflarestorage.com" && url.search === "?delete") {
        const body = String(init.body);
        for (const key of expired) assert.ok(body.includes("<Key>" + key + "</Key>"), "missing " + key);
        assert.ok(!body.includes("fresh"), "must not delete unexpired key");
        return new Response('<?xml version="1.0"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2003-03-15/"/>', { status: 200 });
      }
      throw new Error("unexpected fetch: " + url.href);
    };
    process.once("beforeExit", () => {
      assert.equal(seen.filter((s) => s.includes("?delete")).length, 1);
      assert.equal(seen.filter((s) => s.startsWith("DELETE ")).length, 0);
    });
  `;
  const script = fileURLToPath(new URL("../scripts/release-prune.ts", import.meta.url));
  const run = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(mock), script, "--ci-natives-only", "--max-seconds", "180"],
    { encoding: "utf8", env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: "test" }, timeout: 10_000 },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /20 expired CI chunks to delete/);
  assert.match(run.stdout, /deleted 20 via R2 S3 bulk DeleteObjects \(delete-only actions\) \(0 left for next prune\)/);
});
