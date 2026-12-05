// app-release.ts: the Windows app's installer taken only as its signed words say it; the deltas a feed offers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  deltaFrom,
  desktopReleaseUnverified,
  desktopReleaseWords,
  feedDeltas,
  keyIdOf,
  winReleaseUnverified,
  winReleaseWords,
} from "../src/app-release.ts";
import { conform } from "../src/conform.ts";
import { base64, utf8 } from "../src/util.ts";

const secret = ed25519.utils.randomSecretKey();
const pub = ed25519.getPublicKey(secret);
const keys = [base64(pub)];
const sha = "a".repeat(64);

/// A feed's release with `words` signed by the test key (another key's where `by` is given).
function release(words: object, over: object = {}, by: Uint8Array = secret) {
  const bytes = utf8(JSON.stringify(words));
  const signed = { release: base64(bytes), signature: base64(ed25519.sign(bytes, by)), key: keyIdOf(ed25519.getPublicKey(by)) };
  return { versionCode: 5500, versionName: "0.1.5500", file: "desktop/stillfail-0.1.5500-x64-win.exe", sha256: sha, size: 1234, signed, ...over };
}
const words = { kind: "stillfail-desktop-win", version: "0.1.5500", build: 5500, file: "stillfail-0.1.5500-x64-win.exe", sha256: sha, size: 1234 };

test("a release whose signed words are it is taken", () => {
  assert.equal(winReleaseUnverified(release(words), keys), "");
  // 0.<m>.<n>: any m (the stable releases before it, only said), n its build.
  assert.equal(winReleaseUnverified(release({ ...words, version: "0.34.5500" }), keys), "");
  assert.match(winReleaseUnverified(release({ ...words, version: "0.34.5501" }), keys), /not a Windows release/);
});

test("none signed, or signed by a key not taken, is not", () => {
  const { signed: _, ...bare } = release(words);
  assert.match(winReleaseUnverified(bare, keys), /not signed/);
  assert.match(winReleaseUnverified(release(words, {}, ed25519.utils.randomSecretKey()), keys), /does not take/);
});

test("words changed after signing, or another build, file, hash or size than the feed's, are not", () => {
  const r = release(words);
  r.signed.release = base64(utf8(JSON.stringify({ ...words, size: 9 })));
  assert.match(winReleaseUnverified(r, keys), /does not verify/);
  assert.match(winReleaseUnverified(release(words, { versionCode: 5501 }), keys), /offered as/);
  assert.match(winReleaseUnverified(release(words, { sha256: "b".repeat(64) }), keys), /not the one signed/);
  assert.match(winReleaseUnverified(release(words, { size: 99 }), keys), /not the one signed/);
  assert.match(winReleaseUnverified(release(words, { file: "desktop/other.exe" }), keys), /not the one signed/);
  assert.match(winReleaseUnverified(release({ ...words, kind: "stillfail-desktop-web" }), keys), /not a Windows release/);
});

test("the signed words are had where they verify, with what they say beside the feed", () => {
  const r = winReleaseWords(release({ ...words, raw: { sha256: "c".repeat(64), size: 3000 } }), keys);
  assert.ok("words" in r);
  assert.deepEqual(r.words.raw, { sha256: "c".repeat(64), size: 3000 });
  assert.deepEqual(winReleaseWords(release(words, { size: 99 }), keys), { why: "the feed's installer is not the one signed" });
});

const apk = { versionCode: 8147, versionName: "0.1.8147", file: "android/stillfail-8147.apk", sha256: "a".repeat(64), size: 10_000 };
const delta = (from: number, over: object = {}) => ({ from, file: `android/stillfail-8147.apk.from-${from}.delta`, sha256: "d".repeat(64), size: 900, ...over });

test("a feed's deltas: each from its build, what they make the feed's raw package or else the file itself", () => {
  const feed = { ...apk, deltas: [delta(8142), delta(8140, { size: 1200 })] };
  const own = feedDeltas(feed, apk);
  assert.deepEqual(deltaFrom(own, 8142), { file: "android/stillfail-8147.apk.from-8142.delta", sha256: "d".repeat(64), size: 900, makesSha256: "a".repeat(64), makesSize: 10_000 });
  assert.equal(deltaFrom(own, 8140)!.size, 1200);
  assert.equal(deltaFrom(own, 8141), null);
  assert.equal(deltaFrom(feedDeltas(apk, apk), 8142), null);
  const raw = feedDeltas({ ...feed, raw: { sha256: "b".repeat(64), size: 20_000 } }, apk);
  assert.deepEqual([deltaFrom(raw, 8142)!.makesSha256, deltaFrom(raw, 8142)!.makesSize], ["b".repeat(64), 20_000]);
  // a raw package said wrong: no delta (never the file's hash for what is not the file)
  assert.equal(feedDeltas({ ...feed, raw: { sha256: "B".repeat(64), size: 20_000 } }, apk).deltas.length, 0);
  assert.equal(feedDeltas({ ...feed, raw: { sha256: "b".repeat(64), size: 0 } }, apk).deltas.length, 0);
});

test("a delta malformed, or not smaller than the package, is not offered; the others are", () => {
  const bad = [
    delta(0), delta(-1), delta(1.5), delta(2 ** 53), { ...delta(1), from: "1" },
    delta(2, { file: "/etc/x.delta" }), delta(3, { file: "android/../x.delta" }), delta(4, { file: "https://x.test/a.delta" }),
    delta(5, { file: "a b.delta" }), delta(6, { file: "" }), delta(7, { file: 7 }), delta(8, { file: ".." }),
    delta(9, { sha256: "D".repeat(64) }), delta(10, { sha256: "d".repeat(63) }), delta(11, { sha256: null }),
    delta(12, { size: 0 }), delta(13, { size: 1.5 }), delta(14, { size: "900" }),
    delta(15, { size: 10_000 }), delta(16, { size: 10_001 }), null, 3, "x",
  ];
  const got = feedDeltas({ ...apk, deltas: [...bad, delta(8142)] }, apk);
  assert.deepEqual(got.deltas.map((d) => d.from), [8142]);
  assert.equal(feedDeltas({ ...apk, deltas: { from: 8142 } }, apk).deltas.length, 0);
  // on Windows, what the signed words say it makes or none
  assert.equal(feedDeltas({ ...apk, deltas: [delta(8142)], raw: { sha256: "b".repeat(64), size: 20_000 } }, apk, null).deltas.length, 0);
  assert.equal(deltaFrom(feedDeltas({ ...apk, deltas: [delta(8142)] }, apk, { sha256: "c".repeat(64), size: 30_000 }), 8142)!.makesSha256, "c".repeat(64));
});

test("a feed with raw and deltas still conforms to AppRelease, and they are dropped (as a core from before drops them)", () => {
  const shaped = conform("AppRelease", { ...apk, raw: { sha256: "b".repeat(64), size: 20_000 }, deltas: [delta(8142)] });
  assert.ok("ok" in shaped);
  const ok = (shaped as { ok: Record<string, unknown> }).ok;
  assert.deepEqual([ok.raw, ok.deltas, ok.delta, ok.versionCode], [undefined, undefined, null, 8147]);
  // and one without them, as before
  assert.ok("ok" in conform("AppRelease", apk));
});

test("macOS and Linux signed desktop feeds verify with kind, min_os, expires, and >65535 build numbers", () => {
  const macWords = {
    kind: "stillfail-desktop-mac",
    version: "0.1.70001",
    build: 70001,
    file: "stillfail-beta-0.1.70001-arm64-mac.zip",
    sha256: sha,
    size: 42_000_000,
    min_os: "13.0",
    expires: 1_900_000_000,
  };
  const macFeed = release(macWords, {
    versionCode: 70001,
    versionName: "0.1.70001",
    file: "desktop/stillfail-beta-0.1.70001-arm64-mac.zip",
    size: 42_000_000,
  });
  assert.equal(desktopReleaseUnverified(macFeed, "stillfail-desktop-mac", keys, 1_800_000_000), "");
  const macOk = desktopReleaseWords(macFeed, "stillfail-desktop-mac", keys, 1_800_000_000);
  assert.ok("words" in macOk && macOk.words.min_os === "13.0" && macOk.words.build === 70001);

  // Wrong platform kind (cross-platform replay) is rejected
  assert.match(desktopReleaseUnverified(macFeed, "stillfail-desktop-win", keys, 1_800_000_000), /not a Windows release/);
  assert.match(desktopReleaseUnverified(macFeed, "stillfail-desktop-linux", keys, 1_800_000_000), /not a Linux release/);

  // Expired manifest is rejected when nowSec > expires
  assert.match(desktopReleaseUnverified(macFeed, "stillfail-desktop-mac", keys, 1_900_000_001), /expired/);

  // Malformed min_os or expires is rejected
  assert.match(
    desktopReleaseUnverified(release({ ...macWords, min_os: "13.0-beta" }, { versionCode: 70001, file: "desktop/stillfail-beta-0.1.70001-arm64-mac.zip", size: 42_000_000 }), "stillfail-desktop-mac", keys),
    /min_os is malformed/,
  );
  assert.match(
    desktopReleaseUnverified(release({ ...macWords, expires: -5 }, { versionCode: 70001, file: "desktop/stillfail-beta-0.1.70001-arm64-mac.zip", size: 42_000_000 }), "stillfail-desktop-mac", keys),
    /expiry is malformed/,
  );

  // Linux feed verifies cleanly
  const linuxWords = {
    kind: "stillfail-desktop-linux",
    version: "0.1.70002",
    build: 70002,
    file: "stillfail-mbui-70002-x64-linux.tar.gz",
    sha256: sha,
    size: 36_000_000,
    raw: { sha256: "e".repeat(64), size: 72_000_000 },
  };
  const linuxFeed = release(linuxWords, {
    versionCode: 70002,
    versionName: "0.1.70002",
    file: "linux/stillfail-mbui-70002-x64-linux.tar.gz",
    size: 36_000_000,
    raw: { sha256: "f".repeat(64), size: 99_000_000 },
    deltas: [delta(70001, { file: "linux/stillfail-mbui-70002.from-70001.delta", size: 2_000_000 })],
  });
  assert.equal(desktopReleaseUnverified(linuxFeed, "stillfail-desktop-linux", keys), "");
  const linuxVerified = desktopReleaseWords(linuxFeed, "stillfail-desktop-linux", keys);
  assert.ok("words" in linuxVerified);
  // Signed desktop feeds MUST bind deltas to `words.raw`, never unauthenticated outer `feed.raw`
  const boundDeltas = feedDeltas(linuxFeed, linuxFeed, linuxVerified.words.raw ?? null);
  assert.equal(deltaFrom(boundDeltas, 70001)?.makesSha256, "e".repeat(64));
  assert.equal(deltaFrom(boundDeltas, 70001)?.makesSize, 72_000_000);
  // Signed macOS/Linux feed WITHOUT signed `raw` MUST refuse unauthenticated outer `feed.raw` deltas
  const macFeedWithUnsignedRaw = {
    ...macFeed,
    raw: { sha256: "f".repeat(64), size: 80_000_000 },
    deltas: [delta(70000, { file: "desktop/stillfail-beta-0.1.70001.from-70000.delta", size: 1_000_000 })],
  };
  const macNoRawDeltas = feedDeltas(macFeedWithUnsignedRaw, macFeedWithUnsignedRaw, macOk.words.raw ?? null);
  assert.equal(macNoRawDeltas.deltas.length, 0);
});
