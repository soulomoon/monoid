// The Rust core's asks.rs tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect, Fiber } from "effect";
import { Accounts } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { keyIdOf } from "../src/app-release.ts";
import { Asks, PICTURE_RETRY_MS, PICTURES_KEPT, UPDATE_NOW_TIMEOUT_MS, buddies, devCloud, linkTarget } from "../src/asks.ts";
import { parseAsk } from "../src/asks-parse.ts";
import { pictureRelay, relayedPicture } from "../src/picture-relay.ts";
import { setOwnApp, setTestChannel } from "../src/brand.ts";
import { HostError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { base64, toJsonBytes, utf8 } from "../src/util.ts";
import { answers, call } from "./helpers.ts";
import { run } from "./run.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
// A changelog that says nothing of any build.
const nothing = () => Effect.succeed([] as string[]);

test("still_fail_links_open_in_the_app_and_others_do_not", () => {
  const cloud = "https://app.still.fail";
  assert.deepEqual(linkTarget("https://app.still.fail/invite#abc", cloud), { opens: "invite", token: "abc" });
  assert.equal(linkTarget("https://app.still.fail/invite", cloud), null);
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/security", cloud), { opens: "security", workspace: "ws1" });
  assert.equal(linkTarget("https://app.still.fail/w//security", cloud), null);
  assert.deepEqual(linkTarget("https://ember.3720.org/w/ws1/s/st1/chats/k%3A1", cloud), { opens: "chat", workspace: "ws1", station: "st1", chat: "k:1" });
  assert.deepEqual(linkTarget("https://app.still.fail/o/ws1/st1/ds:C1:1.0?service=web", cloud), { opens: "item", workspace: "ws1", station: "st1", session: "ds:C1:1.0", service: "web" });
  assert.deepEqual(linkTarget("https://app.youdid.wtf/w/ws1/s/st1/chats/k", cloud), { opens: "chat", workspace: "ws1", station: "st1", chat: "k" });
  assert.deepEqual(linkTarget("https://app.still.fail/o/ws1/st1/k", "https://app.youdid.wtf"), { opens: "item", workspace: "ws1", station: "st1", session: "k", service: null });
  // Monoid and still.fail/youdid.wtf share the same cloud backend, so cross-brand links open in-app either way.
  assert.deepEqual(linkTarget("https://app.youdid.wtf/o/ws1/st1/c-1?service=job_1", "https://app.monoid.build"), { opens: "item", workspace: "ws1", station: "st1", session: "c-1", service: "job_1" });
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/chats/k", "https://app.monoid.zone"), { opens: "chat", workspace: "ws1", station: "st1", chat: "k" });
  assert.deepEqual(linkTarget("https://app.monoid.build/o/ws1/st1/c-1?service=job_1", "https://app.still.fail"), { opens: "item", workspace: "ws1", station: "st1", session: "c-1", service: "job_1" });
  assert.deepEqual(linkTarget("https://app.monoid.zone/o/ws1/st1/c-1", "https://app.youdid.wtf"), { opens: "item", workspace: "ws1", station: "st1", session: "c-1", service: null });
  assert.equal(linkTarget("https://app.monoid.build/o/ws1/st1/c-1", "https://selfhosted.example"), null);
  assert.equal(linkTarget("http://app.youdid.wtf/o/ws1/st1/c-1", "https://app.monoid.build"), null);
  assert.equal(linkTarget("https://app.still.fail/o/ws1/st1/k/", cloud).service, null);
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/adb", cloud), { opens: "adbShare", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/profiles", cloud), { opens: "profiles", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("/w/ws1/s/st1/profiles", cloud), { opens: "profiles", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("/o/ws1/st1/profile:sh-1", cloud), { opens: "profiles", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("https://app.still.fail/o/ws1/st1/profile%3Ash-1", cloud), { opens: "profiles", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("/o/ws1/st1/billed:claude", cloud), { opens: "profiles", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/login/l-3", cloud), { opens: "login", workspace: "ws1", station: "st1", login: "l-3" });
  assert.equal(linkTarget("https://app.still.fail/w/ws1/s/st1/login/", cloud), null);
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/services/j-1", cloud), { opens: "service", workspace: "ws1", station: "st1", service: "j-1" });
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/terminal/term-1", cloud), { opens: "terminal", workspace: "ws1", station: "st1", terminal: "term-1" });
  assert.equal(linkTarget("https://app.still.fail/w/ws1/s/st1/services/", cloud), null);
  assert.deepEqual(linkTarget("https://app.still.fail/o/ws1/st1/k?history=k%3A2&entry=12", cloud), { opens: "item", workspace: "ws1", station: "st1", session: "k", service: null, history: "k:2", entry: 12 });
  assert.deepEqual(linkTarget("https://app.still.fail/w/ws1/s/st1/chats/c?history=k", cloud), { opens: "chat", workspace: "ws1", station: "st1", chat: "c", history: "k" });
  assert.deepEqual(linkTarget("?history=k&entry=3", cloud), { opens: "history", history: "k", entry: 3 });
  assert.deepEqual(linkTarget("?history=k&entry=x", cloud), { opens: "history", history: "k" });
  assert.equal(linkTarget("?service=web", cloud), null);
  assert.equal(linkTarget("https://example.com/o/ws1/st1/k", cloud), null);
  assert.equal(linkTarget("https://app.still.fail:8443/o/ws1/st1/k", cloud), null);
  assert.equal(linkTarget("http://app.still.fail/o/ws1/st1/k", cloud), null);
  assert.equal(linkTarget("https://app.still.fail/o/ws1/st1", cloud), null);
  assert.equal(linkTarget("mailto:a@b.c", cloud), null);
  // A path alone is the cloud's own, as the cards for such links take it.
  assert.deepEqual(linkTarget("/w/ws1/s/st1/adb", cloud), { opens: "adbShare", workspace: "ws1", station: "st1" });
  assert.deepEqual(linkTarget("/o/ws1/st1/k", cloud), { opens: "item", workspace: "ws1", station: "st1", session: "k", service: null });
  assert.equal(linkTarget("//example.com/o/ws1/st1/k", cloud), null);
  const dev = "http://10.0.2.2:8877";
  assert.equal(linkTarget("http://10.0.2.2:8877/o/w/s/k", dev).opens, "item");
  assert.equal(linkTarget("https://app.still.fail/o/w/s/k", dev), null);
  assert.ok(devCloud(dev) && devCloud("http://localhost:1") && !devCloud(cloud) && !devCloud("http://10.0.2.2"));
});

test("message links keep their exact destination and reject invalid sequence numbers", () => {
  const cloud = "https://app.still.fail";
  for (const path of ["/o/ws1/st1/chat%3Ac-1", "/w/ws1/s/st1/chats/c-1"]) {
    assert.equal(linkTarget(`${cloud}${path}?message=11`, cloud).message, 11);
    for (const value of ["0", "-1", "1.5", "x", "9007199254740992"]) {
      assert.equal(linkTarget(`${cloud}${path}?message=${value}`, cloud).message, undefined);
    }
  }
  assert.equal(linkTarget(`${cloud}/o/ws1/st1/chat%3Ac-1?message=11`, cloud).session, "chat:c-1");
});

test("a_newer_app_is_asked_for_once_until_a_release_is_said_to_be_out_and_a_picture_once", async () => {
  const host = new FakeHost();
  host.onFetch((req) => {
    if (req.url === "https://stillfail.test/releases/android/latest.json") return jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "android/stillfail-1200.apk", sha256: "ab", size: 9, extra: 1 });
    if (req.url === "https://p.test/a.png") return { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([1, 2, 3]) };
    return jsonResponse(404, {});
  });
  const asks = new Asks(host, nothing);
  const asked = () => host.requests.filter((r) => r.url.endsWith("latest.json")).length;
  const newer = await run(asks.update("android", 1100, false, false));
  assert.deepEqual([newer.versionCode, newer.file, newer.extra], [1200, "android/stillfail-1200.apk", undefined]);
  assert.equal((await run(asks.update("android", 1100, false, false))).versionCode, 1200);
  assert.equal(await run(asks.update("android", 1200, false, false)), null);
  assert.equal(asked(), 1);
  await run(asks.update("android", 1100, true, false));
  assert.equal(asked(), 2);
  // Back in the app (its activity started again), however long after: not asked again until a release is out.
  host.advance(24 * 3600 * 1000);
  await run(asks.update("android", 1100, false, false));
  assert.equal(asked(), 2);
  asks.released();
  await run(asks.update("android", 1100, false, false));
  assert.equal(asked(), 3);
  await run(asks.update("android", 1100, false, false));
  assert.equal(asked(), 3);
  const [a, b] = await run(Effect.all([asks.picture("https://p.test/a.png"), asks.picture("https://p.test/a.png")], { concurrency: "unbounded" }));
  assert.deepEqual([a[0], [...a[1]]], ["image/png", [1, 2, 3]]);
  assert.deepEqual([...b[1]], [1, 2, 3]);
  await run(asks.picture("https://p.test/a.png"));
  assert.equal(host.requests.filter((r) => r.url === "https://p.test/a.png").length, 1);
  // One that could not be fetched (a Google account's where Google cannot be reached) is not asked again a while.
  await assert.rejects(run(asks.picture("https://p.test/gone.png")));
  await assert.rejects(run(asks.picture("https://p.test/gone.png")));
  assert.equal(host.requests.filter((r) => r.url.endsWith("gone.png")).length, 1);
  host.advance(PICTURE_RETRY_MS);
  await assert.rejects(run(asks.picture("https://p.test/gone.png")));
  assert.equal(host.requests.filter((r) => r.url.endsWith("gone.png")).length, 2);
  await assert.rejects(run(asks.picture("file:///etc/passwd")));
});

test("a_picture_asked_together_and_again_comes_whole_each_time_though_the_page_takes_its_bytes_away", async () => {
  // The web's worker moves an answer's bytes to its page (FakeHost.emit does the same): the picture the core holds for
  // the next asking must not be the bytes that went.
  const host = new FakeHost();
  host.onFetch((req) => (req.url === "https://p.test/a.png" ? { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([1, 2, 3]) } : jsonResponse(404, {})));
  const core = await Core.create(host, { clock: host.time.clock });
  try {
    const ui = core.connect();
    call(core, ui, 1, "picture", { url: "https://p.test/a.png" });
    call(core, ui, 2, "picture", { url: "https://p.test/a.png" });
    await host.settle();
    call(core, ui, 3, "picture", { url: "https://p.test/a.png" });
    await host.settle();
    const emitted = host.takeEmitted();
    for (const id of [1, 2, 3]) {
      const m = answers(emitted, id) as { ok?: { type: string }; bytes?: Uint8Array } | undefined;
      assert.deepEqual([m?.ok?.type, [...(m?.bytes ?? [])]], ["image/png", [1, 2, 3]], `picture ${id}`);
    }
    assert.equal(host.requests.filter((r) => r.url === "https://p.test/a.png").length, 1);
  } finally {
    core.close();
  }
});

test("a_picture_is_fetched_where_the_host_says_and_kept_under_its_own_address", async () => {
  const slack = "https://avatars.slack-edge.com/2026-09-27/1_ab_72.jpg";
  const via = pictureRelay("https://app.still.fail", slack);
  const host = new FakeHost();
  host.pictureVia = (url) => (relayedPicture(url) ? pictureRelay("https://app.still.fail", url) : url);
  host.onFetch((req) => (req.url === via ? { status: 200, headers: [["content-type", "image/jpeg"]], body: new Uint8Array([9]) } : jsonResponse(404, {})));
  const asks = new Asks(host, nothing);
  assert.deepEqual([...(await run(asks.picture(slack)))[1]], [9]);
  assert.deepEqual(host.requests.map((r) => r.url), [via]);
  // Slack's alone: what any page may read is fetched from where it is.
  assert.ok(relayedPicture(slack) && relayedPicture("https://ca.slack-edge.com/T1-U1-ab-72"));
  for (const url of ["http://avatars.slack-edge.com/a.jpg", "https://slack-edge.com.example.com/a.jpg", "https://avatars.slack-edge.com:8443/a.jpg", "https://lh3.googleusercontent.com/a/x", "https://x@avatars.slack-edge.com/a.jpg", "not a url"]) {
    assert.equal(relayedPicture(url), false, url);
  }
  assert.equal(via, "https://app.still.fail/v1/pictures?url=https%3A%2F%2Favatars.slack-edge.com%2F2026-09-27%2F1_ab_72.jpg");
});

test("a_picture_had_is_kept_on_the_device_and_answered_from_it_when_the_network_is_gone", async () => {
  const host = new FakeHost();
  let online = true;
  host.onFetch((req) => {
    if (!online) throw new HostError("offline");
    return { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([req.url.length, 7]) };
  });
  const first = new Asks(host, nothing);
  await run(first.picture("https://p.test/a.png"));
  await run(first.picture("https://p.test/0.png"));
  // The app again, the network gone: the one had is there at once, never fetched again.
  online = false;
  const asks = new Asks(host, nothing);
  const [kind, bytes] = await run(asks.picture("https://p.test/a.png"));
  assert.deepEqual([kind, [...bytes]], ["image/png", [20, 7]]);
  assert.equal(host.requests.filter((r) => r.url === "https://p.test/a.png").length, 1);
  await assert.rejects(run(asks.picture("https://p.test/b.png")));
  // Past the bound the least lately had go: the one had again since stays.
  online = true;
  for (let i = 1; i < PICTURES_KEPT; i++) await run(asks.picture(`https://p.test/${i}.png`));
  online = false;
  const later = new Asks(host, nothing);
  await run(later.picture("https://p.test/a.png"));
  await assert.rejects(run(later.picture("https://p.test/0.png")));
  await run(later.picture(`https://p.test/${PICTURES_KEPT - 1}.png`));
  assert.equal([...host.storage.keys()].filter((k) => k.startsWith("picture-")).length, PICTURES_KEPT);
});

test("an_account_whose_picture_changed_shows_its_last_one_until_the_new_one_is_had", async () => {
  const host = new FakeHost();
  let reached = new Set(["https://g.test/old"]);
  host.onFetch((req) => {
    if (!reached.has(req.url)) throw new HostError("unreachable");
    return { status: 200, headers: [["content-type", "image/jpeg"]], body: new Uint8Array([req.url.endsWith("old") ? 1 : 2]) };
  });
  const account = { sub: "u1", email: "u@x.test", name: "U", picture: "https://g.test/old", access: "a", refresh: "r", access_expires: 9e9 };
  host.storage.set("accounts", toJsonBytes([account]));
  let accounts = await run(Accounts.load(host));
  let asks = new Asks(host, nothing);
  asks.follow(accounts);
  await run(asks.picture("https://g.test/old"));
  await run(accounts.profile("u1", { user: { name: "U", picture: "https://g.test/new" } }));
  assert.deepEqual([...(await run(asks.picture("https://g.test/new")))[1]], [1]);
  // Across the app's start too, and changed again before the new one was ever had.
  accounts = await run(Accounts.load(host));
  asks = new Asks(host, nothing);
  asks.follow(accounts);
  await run(accounts.profile("u1", { user: { picture: "https://g.test/newer" } }));
  assert.deepEqual([...(await run(asks.picture("https://g.test/newer")))[1]], [1]);
  // Once reached, the new one.
  reached = new Set(["https://g.test/newer"]);
  host.advance(PICTURE_RETRY_MS);
  assert.deepEqual([...(await run(new Asks(host, nothing).picture("https://g.test/newer")))[1]], [2]);
  // Nothing stands in for a picture no account had.
  await assert.rejects(run(new Asks(host, nothing).picture("https://g.test/other")));
});

test("a_newer_build_comes_with_what_it_brings_the_app", async () => {
  const host = new FakeHost();
  host.onFetch(() => jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "android/stillfail-1200.apk", sha256: "ab", size: 9 }));
  const asked: [number, number][] = [];
  const asks = new Asks(host, (from, to) => Effect.sync(() => (asked.push([from, to]), from < 1150 ? ["修复：一件事"] : [])));
  assert.deepEqual((await run(asks.update("android", 1100, false, false))).news, ["修复：一件事"]);
  assert.deepEqual((await run(asks.update("android", 1150, false, false))).news, []);
  assert.equal(await run(asks.update("android", 1200, false, false)), null);
  assert.deepEqual(asked, [[1100, 1200], [1150, 1200]]);
});

test("an_explicit_update_gets_the_newest_build_or_fails_instead_of_using_the_cached_one", async () => {
  const host = new FakeHost();
  let served = 1200;
  host.onFetch(() => {
    if (served === 0) throw new HostError("offline");
    if (served === 1) return jsonResponse(503, {});
    if (served === 2) return jsonResponse(200, { invalid: true });
    return jsonResponse(200, { versionCode: served, versionName: `0.1.${served}`, file: `android/stillfail-${served}.apk`, sha256: "ab", size: 9 });
  });
  const asks = new Asks(host, nothing);
  assert.equal((await run(asks.update("android", 1100, false, false))).versionCode, 1200);
  served = 1300;
  assert.equal((await run(asks.update("android", 1100, false, false))).versionCode, 1200);
  const latest = await run(asks.update("android", 1100, true, false));
  assert.equal(latest.versionCode, 1300);
  assert.equal(latest.file, "android/stillfail-1300.apk");
  for (const failure of [0, 1, 2]) {
    served = failure;
    await assert.rejects(run(asks.update("android", 1100, true, false)));
  }
  served = 1100;
  assert.equal(await run(asks.update("android", 1100, true, false)), null);
});

test("a_windows_build_is_offered_only_as_its_signed_words_say_it", async () => {
  // (taken where they verify: app-release.test.ts; one the feed says alone, or signed by another key, is not)
  const host = new FakeHost();
  let signed: J = undefined;
  host.onFetch((req) => {
    if (req.url !== "https://stillfail.test/releases/win/latest.json") return jsonResponse(404, {});
    return jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "desktop/stillfail-0.1.1200-x64-win.exe", sha256: "ab", size: 9, signed });
  });
  const asks = new Asks(host, nothing);
  assert.equal(await run(asks.update("win", 1100, false, false)), null);
  await assert.rejects(run(asks.update("win", 1100, true, false)), /签名校验/);
  signed = { release: "e30=", signature: "AA==", key: "0000000000000000" };
  await assert.rejects(run(asks.update("win", 1100, true, false)), /签名校验/);
  assert.equal(await run(asks.update("android", 1100, true, false).pipe(Effect.orElseSucceed(() => null))), null);
});

test("a_windows_build_signed_by_a_key_the_app_adds_is_offered_and_parsed_from_the_ask", async () => {
  // (the app's environment's STILLFAIL_RELEASE_KEYS, as the station's and the desktop app's: a test's own releases)
  const secret = ed25519.utils.randomSecretKey();
  const key = base64(ed25519.getPublicKey(secret));
  const sha = "a".repeat(64);
  const words = utf8(JSON.stringify({ kind: "stillfail-desktop-win", version: "0.1.1200", build: 1200, file: "stillfail-0.1.1200-x64-win.exe", sha256: sha, size: 9 }));
  const signed = { release: base64(words), signature: base64(ed25519.sign(words, secret)), key: keyIdOf(ed25519.getPublicKey(secret)) };
  const host = new FakeHost();
  host.onFetch((req) =>
    req.url === "https://stillfail.test/releases/win/latest.json"
      ? jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "desktop/stillfail-0.1.1200-x64-win.exe", sha256: sha, size: 9, signed })
      : jsonResponse(404, {}),
  );
  await assert.rejects(run(new Asks(host, nothing).update("win", 1100, true, false)), /签名校验/);
  const ask = parseAsk("app.update", { platform: "win", versionCode: 1100, now: true, keys: [key, 3, ""] });
  assert.deepEqual(ask, { kind: "appUpdate", platform: "win", version: 1100, now: true, keys: [key] });
  const accounts = await run(Accounts.load(host));
  assert.equal(((await run(new Asks(host, nothing).run(ask!, accounts))) as J).versionCode, 1200);
  assert.deepEqual(parseAsk("app.update", { platform: "win", versionCode: 1100 }), { kind: "appUpdate", platform: "win", version: 1100, now: false, keys: [] });
});

test("windows_on_arm64_asks_its_own_feed_and_takes_only_what_is_signed_as_a_windows_build", async () => {
  // (win-arm64: the ARM64 app's feed, beside x64's win; its installers signed --kind stillfail-desktop-win as x64's)
  const secret = ed25519.utils.randomSecretKey();
  const key = base64(ed25519.getPublicKey(secret));
  const sha = "a".repeat(64);
  const sign = (kind: string) => {
    const words = utf8(JSON.stringify({ kind, version: "0.1.1200", build: 1200, file: "stillfail-beta-0.1.1200-arm64-win.exe", sha256: sha, size: 9 }));
    return { release: base64(words), signature: base64(ed25519.sign(words, secret)), key: keyIdOf(ed25519.getPublicKey(secret)) };
  };
  let signed: J = undefined;
  const asked: string[] = [];
  const host = new FakeHost();
  host.onFetch((req) => {
    asked.push(req.url);
    return req.url === "https://stillfail.test/releases/win-arm64/beta/latest.json"
      ? jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "desktop/stillfail-beta-0.1.1200-arm64-win.exe", sha256: sha, size: 9, signed })
      : jsonResponse(404, {});
  });
  const asks = new Asks(host, nothing);
  // unsigned: never offered, as x64's
  assert.equal(await run(asks.update("win-arm64", 1100, false, true, [key])), null);
  await assert.rejects(run(asks.update("win-arm64", 1100, true, true, [key])), /签名校验/);
  // signed as another platform's: not a Windows build
  signed = sign("stillfail-desktop-linux");
  await assert.rejects(run(asks.update("win-arm64", 1100, true, true, [key])), /签名校验/);
  signed = sign("stillfail-desktop-win");
  const got = await run(asks.update("win-arm64", 1100, true, true, [key]));
  assert.equal(got.versionCode, 1200);
  assert.equal(got.file, "desktop/stillfail-beta-0.1.1200-arm64-win.exe");
  assert.ok(asked.every((u) => u === "https://stillfail.test/releases/win-arm64/beta/latest.json"));
});

test("a_windows_feed_refuses_the_other_machine_s_installer_signed_whole", async () => {
  // (x64's and ARM64's installers signed with the same kind: what binds one to its feed is its signed file's name)
  const secret = ed25519.utils.randomSecretKey();
  const key = base64(ed25519.getPublicKey(secret));
  const sha = "a".repeat(64);
  const signedFor = (file: string) => {
    const words = utf8(JSON.stringify({ kind: "stillfail-desktop-win", version: "0.1.1200", build: 1200, file, sha256: sha, size: 9 }));
    return { versionCode: 1200, versionName: "0.1.1200", file: `desktop/${file}`, sha256: sha, size: 9, signed: { release: base64(words), signature: base64(ed25519.sign(words, secret)), key: keyIdOf(ed25519.getPublicKey(secret)) } };
  };
  const x64 = "stillfail-0.1.1200-x64-win.exe", arm = "stillfail-0.1.1200-arm64-win.exe";
  for (const [feed, wrong, right] of [["win", arm, x64], ["win-arm64", x64, arm]] as const) {
    let served = wrong;
    const host = new FakeHost();
    host.onFetch((req) => (req.url === `https://stillfail.test/releases/${feed}/latest.json` ? jsonResponse(200, signedFor(served)) : jsonResponse(404, {})));
    const asks = new Asks(host, nothing);
    assert.equal(await run(asks.update(feed, 1100, false, false, [key])), null, `${feed} takes no ${wrong}`);
    await assert.rejects(run(asks.update(feed, 1100, true, false, [key])), /签名校验/);
    served = right;
    assert.equal((await run(asks.update(feed, 1100, true, false, [key]))).file, `desktop/${right}`);
  }
});

test("a_newer_build_comes_with_the_delta_from_the_build_asking_and_none_for_another", async () => {
  const sha = (c: string) => c.repeat(64);
  const host = new FakeHost();
  host.onFetch(() =>
    jsonResponse(200, {
      versionCode: 1200, versionName: "0.1.1200", file: "android/stillfail-1200.apk", sha256: sha("a"), size: 9000,
      deltas: [
        { from: 1100, file: "android/stillfail-1200.apk.from-1100.delta", sha256: sha("1"), size: 700 },
        { from: 1150, file: "android/stillfail-1200.apk.from-1150.delta", sha256: sha("2"), size: 400 },
        { from: 1160, file: "android/../x.delta", sha256: sha("3"), size: 400 },
        { from: 1170, file: "android/big.delta", sha256: sha("4"), size: 9000 },
      ],
      // (the feed's own word for the answer's field is not taken)
      delta: { file: "android/evil.delta", sha256: sha("e"), size: 1, makesSha256: sha("e"), makesSize: 1 },
    }),
  );
  const asks = new Asks(host, nothing);
  const from1100 = await run(asks.update("android", 1100, false, false));
  assert.deepEqual(from1100.delta, { file: "android/stillfail-1200.apk.from-1100.delta", sha256: sha("1"), size: 700, makesSha256: sha("a"), makesSize: 9000 });
  // the one release kept for the feed, another build asking: its own
  assert.equal((await run(asks.update("android", 1150, false, false))).delta.file, "android/stillfail-1200.apk.from-1150.delta");
  for (const version of [1101, 1160, 1170]) assert.equal((await run(asks.update("android", version, false, false))).delta, null, `${version}`);
  assert.equal(host.requests.length, 1);
  assert.equal(from1100.versionCode, 1200);
  // (a feed without deltas, as before: none)
  const bare = new FakeHost();
  bare.onFetch(() => jsonResponse(200, { versionCode: 1200, versionName: "0.1.1200", file: "android/stillfail-1200.apk", sha256: "ab", size: 9 }));
  assert.equal((await run(new Asks(bare, nothing).update("android", 1100, true, false))).delta, null);
});

test("a_windows_build_offers_a_delta_only_for_the_raw_installer_its_signed_words_say", async () => {
  const secret = ed25519.utils.randomSecretKey();
  const key = base64(ed25519.getPublicKey(secret));
  const sha = (c: string) => c.repeat(64);
  const feedRaw = { sha256: sha("f"), size: 50_000 };
  const feed = (signedRaw: J) => {
    const words = utf8(JSON.stringify({ kind: "stillfail-desktop-win", version: "0.1.1200", build: 1200, file: "stillfail-0.1.1200-x64-win.exe", sha256: sha("a"), size: 9000, ...(signedRaw ? { raw: signedRaw } : {}) }));
    const signed = { release: base64(words), signature: base64(ed25519.sign(words, secret)), key: keyIdOf(ed25519.getPublicKey(secret)) };
    return {
      versionCode: 1200, versionName: "0.1.1200", file: "desktop/stillfail-0.1.1200-x64-win.exe", sha256: sha("a"), size: 9000, signed, raw: feedRaw,
      deltas: [{ from: 1100, file: "desktop/stillfail-0.1.1200-x64-win.exe.from-1100.delta", sha256: sha("1"), size: 700 }],
    };
  };
  let served: J = feed({ sha256: sha("c"), size: 40_000 });
  const host = new FakeHost();
  host.onFetch(() => jsonResponse(200, served));
  const asks = new Asks(host, nothing);
  const got = await run(asks.update("win", 1100, true, false, [key]));
  assert.deepEqual([got.delta.file, got.delta.makesSha256, got.delta.makesSize], ["desktop/stillfail-0.1.1200-x64-win.exe.from-1100.delta", sha("c"), 40_000]);
  // signed words without `raw`: the build offered whole, the feed's unsigned raw not taken
  served = feed(null);
  const whole = await run(asks.update("win", 1100, true, false, [key]));
  assert.deepEqual([whole.versionCode, whole.delta], [1200, null]);
  // signed `raw` said wrong: whole as well
  served = feed({ sha256: "nope", size: 40_000 });
  assert.equal((await run(asks.update("win", 1100, true, false, [key]))).delta, null);
});

test("a_beta_app_takes_its_builds_from_the_beta_feed", async () => {
  const release = (code: number) => ({ versionCode: code, versionName: `0.1.${code}`, file: `android/stillfail-${code}.apk`, sha256: "ab", size: 9 });
  const feeds = (req: { url: string }) =>
    req.url === "https://stillfail.test/releases/android/latest.json"
      ? jsonResponse(200, release(1200))
      : req.url === "https://stillfail.test/releases/android/beta/latest.json"
        ? jsonResponse(200, release(1250))
        : jsonResponse(404, {});
  let host = new FakeHost();
  host.onFetch(feeds);
  let asks = new Asks(host, nothing);
  let accounts = await run(Accounts.load(host));
  assert.equal(((await run(asks.run({ kind: "appUpdate", platform: "android", version: 1100, now: false, keys: [] }, accounts))) as J).versionCode, 1200);
  assert.ok(host.requests.every((r) => !r.url.includes("/beta/")));
  // (youdid.wtf: still.fail's own app on the test channel, as the core says it from its host at the start)
  setTestChannel(true);
  host = new FakeHost();
  host.isBeta = true;
  host.onFetch(feeds);
  asks = new Asks(host, nothing);
  accounts = await run(Accounts.load(host));
  const newer = (await run(asks.run({ kind: "appUpdate", platform: "android", version: 1100, now: false, keys: [] }, accounts))) as J;
  assert.deepEqual([newer.versionCode, newer.file], [1250, "android/stillfail-1250.apk"]);
  assert.equal(await run(asks.run({ kind: "appUpdate", platform: "android", version: 1250, now: true, keys: [] }, accounts)), null);
  assert.ok(host.requests.every((r) => r.url.endsWith("/android/beta/latest.json")));
  assert.equal(host.requests.length, 2);
  // An app of its own on the test channel (still.fail mbui): its feed as it names it.
  setOwnApp(false);
  host = new FakeHost();
  host.isBeta = true;
  host.onFetch((req) => (req.url === "https://stillfail.test/releases/android/mbui/latest.json" ? jsonResponse(200, { ...release(1260), file: "android/mbui/stillfail-1260.apk" }) : jsonResponse(404, {})));
  asks = new Asks(host, nothing);
  accounts = await run(Accounts.load(host));
  assert.equal(((await run(asks.run({ kind: "appUpdate", platform: "android/mbui", version: 1100, now: false, keys: [] }, accounts))) as J).versionCode, 1260);
  assert.ok(host.requests.every((r) => r.url.endsWith("/android/mbui/latest.json")));
  setOwnApp(true);
  setTestChannel(false);
});

test("the_calls_are_known_by_name", () => {
  assert.deepEqual(parseAsk("link.parse", { url: "https://x" }), { kind: "linkParse", url: "https://x" });
  assert.deepEqual(parseAsk("app.update", { platform: "android", versionCode: 3 }), { kind: "appUpdate", platform: "android", version: 3, now: false, keys: [] });
  assert.throws(() => parseAsk("app.update", { platform: "android" }));
  assert.deepEqual(parseAsk("buddies", {}), { kind: "buddies" });
  assert.equal(parseAsk("session.stop", {}), null);
});

test("the_buddies_are_the_web_s_list", () => {
  const all = buddies();
  assert.ok(Array.isArray(all) && all.length > 5);
  assert.ok(typeof all[0].id === "string" && typeof all[0].label === "string" && typeof all[0].bg === "string");
});

test("a_picture_asked_as_kept_is_answered_from_the_device_at_once_or_with_none_its_fetch_set_off_for_the_next_asking", async () => {
  const host = new FakeHost();
  let fetched = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  host.onFetch(async (req) => {
    fetched++;
    await gate;
    return { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([req.url.length, 3]) };
  });
  const asks = new Asks(host, nothing);
  assert.deepEqual(parseAsk("picture", { url: "https://p.test/a.png", kept: true }), { kind: "picture", url: "https://p.test/a.png", kept: true });
  assert.deepEqual(parseAsk("picture", { url: "https://p.test/a.png" }), { kind: "picture", url: "https://p.test/a.png", kept: false });
  // Not on the device: none at once, the network not waited for, its fetch set off.
  const [kind, bytes] = await run(asks.pictureKept("https://p.test/a.png"));
  assert.deepEqual([kind, bytes.length], ["", 0]);
  // The asking that follows shares that one fetch.
  const asked = run(asks.picture("https://p.test/a.png"));
  release();
  assert.deepEqual([...(await asked)[1]], [20, 3]);
  assert.equal(fetched, 1);
  // Kept now: answered from the device, again without the network.
  const again = new Asks(host, nothing);
  const [k2, b2] = await run(again.pictureKept("https://p.test/a.png"));
  assert.deepEqual([k2, [...b2]], ["image/png", [20, 3]]);
  assert.equal(fetched, 1);
  await assert.rejects(run(asks.pictureKept("file:///etc/passwd")));
});

test("interrupting the leader of Asks.picture cleans up the unsettled entry for waiters and later callers", async () => {
  const host = new FakeHost();
  host.onFetch((req) => {
    if (req.url === "https://p.test/sole.png") return { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([4, 5, 6]) };
    if (req.url === "https://p.test/shared.png") return { status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([7, 8, 9]) };
    return jsonResponse(404, {});
  });
  const asks = new Asks(host, nothing);

  const waitReq = async (url: string, count: number) => {
    for (let i = 0; i < 100 && host.requests.filter((r) => r.url === url).length < count; i++) await Promise.resolve();
    assert.equal(host.requests.filter((r) => r.url === url).length, count);
  };

  // 1. Sole caller interrupted mid-fetch: a follow-up call starts a fresh fetch and succeeds instead of hanging.
  host.hold("sole.png");
  const sole = Effect.runFork(asks.picture("https://p.test/sole.png"));
  await waitReq("https://p.test/sole.png", 1);
  await run(Fiber.interrupt(sole));
  const [soleType, soleBytes] = await run(asks.picture("https://p.test/sole.png"));
  assert.deepEqual([soleType, [...soleBytes]], ["image/png", [4, 5, 6]]);
  assert.equal(host.requests.filter((r) => r.url === "https://p.test/sole.png").length, 2);

  // 2. Concurrent waiter seamlessly takes over when the leader is interrupted mid-fetch.
  host.hold("shared.png");
  const leader = Effect.runFork(asks.picture("https://p.test/shared.png"));
  await waitReq("https://p.test/shared.png", 1);
  const waiter = Effect.runFork(asks.picture("https://p.test/shared.png"));
  await Promise.resolve();
  assert.equal(host.requests.filter((r) => r.url === "https://p.test/shared.png").length, 1);
  await run(Fiber.interrupt(leader));
  const [sharedType, sharedBytes] = await run(Fiber.join(waiter));
  assert.deepEqual([sharedType, [...sharedBytes]], ["image/png", [7, 8, 9]]);
  assert.equal(host.requests.filter((r) => r.url === "https://p.test/shared.png").length, 2);
});

test("signed macOS and Linux feeds bind deltas strictly to signed raw and respect manifest expiry in cache", async () => {
  const secret = ed25519.utils.randomSecretKey();
  const key = base64(ed25519.getPublicKey(secret));
  const sha = (c: string) => c.repeat(64);
  const makeMacFeed = (signedRaw: J, expires: number) => {
    const wordsObj: Record<string, unknown> = {
      kind: "stillfail-desktop-mac",
      version: "0.1.70001",
      build: 70001,
      file: "stillfail-0.1.70001-arm64-mac.zip",
      sha256: sha("a"),
      size: 9000,
      expires,
    };
    if (signedRaw) wordsObj.raw = signedRaw;
    const words = utf8(JSON.stringify(wordsObj));
    const signed = { release: base64(words), signature: base64(ed25519.sign(words, secret)), key: keyIdOf(ed25519.getPublicKey(secret)) };
    return {
      versionCode: 70001,
      versionName: "0.1.70001",
      file: "desktop/stillfail-0.1.70001-arm64-mac.zip",
      sha256: sha("a"),
      size: 9000,
      signed,
      raw: { sha256: sha("f"), size: 50_000 },
      deltas: [{ from: 70000, file: "desktop/stillfail-0.1.70001-arm64-mac.zip.from-70000.delta", sha256: sha("1"), size: 700 }],
    };
  };

  let nowSec = 1_800_000_000;
  let served: J = makeMacFeed(null, nowSec + 60);
  const host = new FakeHost();
  host.nowMs = () => nowSec * 1000;
  host.onFetch(() => jsonResponse(200, served));
  const asks = new Asks(host, nothing);

  // 1. Signed macOS feed WITHOUT signed.raw MUST NOT fall back to unauthenticated outer feed.raw
  const noRaw = await run(asks.update("mac", 70000, false, false, [key]));
  assert.equal(noRaw.versionCode, 70001);
  assert.equal(noRaw.delta, null);
  assert.equal(host.requests.length, 1);

  // 2. While within expires, cache hits (no second fetch)
  nowSec += 30;
  const cached = await run(asks.update("mac", 70000, false, false, [key]));
  assert.equal(cached.versionCode, 70001);
  assert.equal(host.requests.length, 1);

  // 3. Once nowSec > expires, cache invalidates, refetches, and rejects expired feed
  nowSec += 31;
  const expired = await run(asks.update("mac", 70000, false, false, [key]));
  assert.equal(expired, null);
  assert.equal(host.requests.length, 2);

  // 4. Fresh signed macOS feed WITH signed.raw offers delta bound to signed.raw (not outer feed.raw)
  served = makeMacFeed({ sha256: sha("c"), size: 40_000 }, nowSec + 3600);
  const withRaw = await run(asks.update("mac", 70000, false, false, [key]));
  assert.equal(withRaw.versionCode, 70001);
  assert.equal(withRaw.delta.makesSha256, sha("c"));
  assert.equal(withRaw.delta.makesSize, 40_000);

  // 5. Stripped-signature unsigned macOS/Linux feeds >= SIGNED_DESKTOP_FROM_BUILD MUST be rejected
  const { signed: _drop, ...unsignedMac } = served;
  served = unsignedMac;
  assert.deepEqual(await run(asks.update("mac", 70000, false, false, [key])), withRaw); // still cached valid release
  await assert.rejects(run(asks.update("mac", 70000, true, false, [key])), /签名校验/);
  const linuxAsks = new Asks(host, nothing);
  served = { versionCode: 70002, versionName: "0.1.70002", file: "linux/stillfail-mbui-70002-x64-linux.tar.gz", sha256: sha("a"), size: 9000 };
  assert.equal(await run(linuxAsks.update("linux", 70000, false, false, [key])), null);
  await assert.rejects(run(linuxAsks.update("linux", 70000, true, false, [key])), /签名校验/);
});

test("an explicit app.update (now: true) times out at UPDATE_NOW_TIMEOUT_MS and keeps the cached release", async () => {
  const host = new FakeHost();
  let releaseFetch: (() => void) | null = null;
  let served = 1200;
  host.onFetch((req) => {
    if (req.url === "https://stillfail.test/releases/android/latest.json") {
      return jsonResponse(200, { versionCode: served, versionName: `0.1.${served}`, file: `android/stillfail-${served}.apk`, sha256: "ab", size: 9 });
    }
    return jsonResponse(404, {});
  });
  const core = await Core.create(host, { clock: host.time.clock });
  try {
    const ui = core.connect();
    call(core, ui, 1, "app.update", { platform: "android", versionCode: 1100, now: false });
    await host.settle();
    const first = answers(host.takeEmitted(), 1) as { ok?: { versionCode: number } } | undefined;
    assert.equal(first?.ok?.versionCode, 1200);

    // Hold the explicit now: true fetch past UPDATE_NOW_TIMEOUT_MS.
    served = 1300;
    releaseFetch = host.hold("latest.json");
    call(core, ui, 2, "app.update", { platform: "android", versionCode: 1100, now: true });
    await host.time.pass(UPDATE_NOW_TIMEOUT_MS - 1);
    assert.equal(answers(host.emitted, 2), undefined);

    await host.time.pass(1);
    await host.settle();
    const timedOut = answers(host.takeEmitted(), 2) as { error?: { code: string; message: string } } | undefined;
    assert.equal(timedOut?.error?.code, "app_update");
    assert.ok(timedOut?.error?.message && timedOut.error.message.length > 0);

    // Releasing the late fetch after timeout must not emit a duplicate answer or overwrite the cached 1200 release.
    releaseFetch();
    await host.settle();
    assert.equal(host.takeEmitted().length, 0);

    call(core, ui, 3, "app.update", { platform: "android", versionCode: 1100, now: false });
    await host.settle();
    const kept = answers(host.takeEmitted(), 3) as { ok?: { versionCode: number } } | undefined;
    assert.equal(kept?.ok?.versionCode, 1200);
  } finally {
    core.close();
  }
});
