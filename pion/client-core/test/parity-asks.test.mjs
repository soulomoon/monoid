// The asks and the changelog of the Pion client core against the live TypeScript core: `vault_core`'s
// `app_release.pion` against `client/core-ts/src/app-release.ts` (a desktop release's signed words, its deltas), `sync`'s
// `feed_release` against `client/core-ts/src/asks.ts` `Asks.update` run whole over a stood-in host (which feed must
// verify, the Windows machine its signed file names, the cache's expiry by its words, the delta from the build asking),
// `present`'s `changelog.pion` against `client/core-ts/src/changelog.ts` (`item`, `value` shaped as `ChangelogView`,
// `brings`, `device`) and `asks_pure.pion` against `asks.ts` (`buddies`, `devCloud`, the pictures kept). Every value is
// made here by a seeded generator, asked of both and compared whole; nothing expected is written down but where this
// core is stricter on purpose (a signature that is not canonical, RFC 8032).
//
//   node --test pion/client-core/test/parity-asks.test.mjs   (PIONC=<pionc> to pick the compiler)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "../../../client/core-ts/node_modules/effect/dist/index.js";
import { ed25519 } from "../../../client/core-ts/node_modules/@noble/curves/ed25519.js";
import * as release from "../../../client/core-ts/src/app-release.ts";
import { Asks, buddies, devCloud } from "../../../client/core-ts/src/asks.ts";
import { Changelog, item } from "../../../client/core-ts/src/changelog.ts";
import { conform } from "../../../client/core-ts/src/conform.ts";
import { setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { FakeHost, TestTime, jsonResponse } from "../../../client/core-ts/src/testing.ts";
import { base64, hex, sha256, utf8 } from "../../../client/core-ts/src/util.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

function makeRng(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
    chance(p) {
      return this.next() < p;
    },
    bytes(n) {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = this.int(0, 255);
      return out;
    },
  };
}

class Rpc {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d));
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        this.queue.shift()?.(JSON.parse(line));
      }
    });
  }
  async ok(op, args) {
    const r = await new Promise((resolve) => {
      this.queue.push(resolve);
      this.proc.stdin.write(JSON.stringify({ op, args }) + "\n");
    });
    if ("err" in r) throw new Error(`${op}: ${r.err}\n${this.stderr}`);
    return r.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let bin;
const counts = { words: 0, deltas: 0, update: 0, item: 0, value: 0, brings: 0, device: 0, pure: 0 };

before(() => {
  // (one build shared by the suites a run takes together, `PION_PARITY_BIN`, else its own)
  if (process.env.PION_PARITY_BIN) bin = process.env.PION_PARITY_BIN;
  else {
    bin = path.join(os.tmpdir(), `pion-asks-parity-${process.pid}`);
    execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "pipe" });
  }
  rpc = new Rpc(bin);
});

after(() => {
  rpc?.close();
  if (bin && bin !== process.env.PION_PARITY_BIN) execFileSync("rm", ["-f", bin]);
  console.log("asks parity checks (0 diffs):", counts, "reached:", { ...taken, whys: [...taken.whys] });
});

/// A value through JSON, as both cores read it off the wire (`undefined` fields left out).
const wire = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// ── the signed words of a desktop release ──

const SECRETS = [1, 2, 3].map((i) => {
  const r = makeRng(7000 + i);
  return r.bytes(32);
});
const PUBS = SECRETS.map((s) => ed25519.getPublicKey(s));
const KINDS = ["stillfail-desktop-win", "stillfail-desktop-mac", "stillfail-desktop-linux"];
const SUFFIX = { "stillfail-desktop-win": ["-x64-win.exe", "-arm64-win.exe"], "stillfail-desktop-mac": ["-mac.zip"], "stillfail-desktop-linux": ["-linux.tar.gz", "-arm64-linux.tar.gz"] };

/// A desktop feed (`latest.json`) with signed words, each part of it as it should be or, at random, not.
function feedOf(rng) {
  const kind = rng.pick(KINDS);
  const build = rng.chance(0.5) ? rng.int(12000, 13500) : rng.pick([1, 5500, 12679, 12680, 12681, 70000, 2 ** 53 - 1, 2 ** 53, 0, -3, 4.5]);
  const file = `stillfail-0.1.${build}${rng.pick(SUFFIX[kind])}`;
  const sha = hex(sha256(rng.bytes(8)));
  const size = rng.int(1000, 100000);
  const words = { kind, version: `0.1.${build}`, build, file, sha256: sha, size };
  const rawPkg = { sha256: hex(sha256(rng.bytes(4))), size: size * 3 };
  if (rng.chance(0.5)) words.raw = rawPkg;
  // the words as made otherwise
  const m = rng.int(0, 44);
  if (m === 1) words.kind = rng.pick(KINDS);
  if (m === 2) words.version = rng.pick([`0.2.${build}`, `1.1.${build}`, `0.1.${build}x`, `0..${build}`, 5, [`0.1.${build}`], null]);
  if (m === 3) words.build = rng.pick([`${build}`, build + 1, null]);
  if (m === 4) words.expires = rng.pick([1, 2000000000, 0, -1, 1.5, "1", null, 9007199254740992]);
  if (m === 5) words.min_os = rng.pick(["10", "10.15", "10.0.19041.1", "1.2.3.4.5", "", "10.", "a", 10, null]);
  if (m === 6) words.raw = rng.pick([{ sha256: hex(sha256(rng.bytes(4))), size: size * 3 }, { sha256: "ZZ", size: 1 }, null, { size: 1 }]);
  if (m === 7) words.file = `desktop/${file}`;
  if (m === 8) words.sha256 = hex(sha256(rng.bytes(8)));
  if (m === 9) words.size = size + 1;
  if (m === 10) words.extra = { nested: [1, 2] };
  if (m === 11) delete words.file;
  if (m === 12) words.expires = rng.int(1700000000, 1900000000);
  const by = rng.int(0, 2);
  let text = JSON.stringify(words);
  if (m === 13) text = text.replace(/"build":/, '"build":0,"build":');
  if (m === 14) text = "﻿" + text;
  if (m === 15) text = text.slice(0, -1);
  let bytes = utf8(text);
  if (m === 16) bytes = new Uint8Array([...bytes, 0xff]);
  let signature = ed25519.sign(bytes, SECRETS[by]);
  if (m === 17) {
    signature = signature.slice();
    signature[rng.int(0, 63)] ^= 1 << rng.int(0, 7);
  }
  const signed = { release: base64(bytes), signature: base64(signature), key: release.keyIdOf(PUBS[by]) };
  if (m === 18) signed.key = rng.pick(["0000000000000000", null, 7]);
  if (m === 19) signed.release = signed.release.replace(/=*$/, "") + rng.pick(["", "=", "A=", "%"]);
  if (m === 20) signed.signature = rng.pick(["", "AAAA", null]);
  const outer = { versionCode: build, versionName: `0.1.${build}`, file: `desktop/${file}`, sha256: sha, size, signed };
  if (m === 21) outer.versionCode = rng.pick([build + 1, `${build}`, 2 ** 63, 1e20, -(2 ** 60)]);
  if (m === 22) outer.file = rng.pick([file, null, undefined, 7, [`a/${file}`]]);
  if (rng.chance(0.08)) delete outer.signed;
  if (rng.chance(0.3)) outer.raw = rng.chance(0.5) ? rawPkg : { sha256: hex(sha256(rng.bytes(4))), size: size * 3 };
  if (rng.chance(0.7)) {
    outer.deltas = [];
    for (let i = rng.int(0, 4); i > 0; i--) {
      outer.deltas.push(rng.pick([
        { from: rng.int(1, build), file: `desktop/d-${i}.delta`, sha256: hex(sha256(rng.bytes(4))), size: rng.int(1, size * 2) },
        { from: build - rng.int(1, 3), file: `desktop/d-${i}.delta`, sha256: hex(sha256(rng.bytes(4))), size: rng.int(1, size - 1) },
        { from: build - rng.int(1, 3), file: `desktop/d-${i}.delta`, sha256: hex(sha256(rng.bytes(4))), size: rng.int(1, size - 1) },
        { from: 0, file: "x", sha256: "a".repeat(64), size: 5 },
        { from: build - 1, file: "../up", sha256: "a".repeat(64), size: 5 },
        { from: build - 1, file: "/abs", sha256: "a".repeat(64), size: 5 },
        { from: build - 1, file: "a b", sha256: "a".repeat(64), size: 5 },
        { from: build - 1, file: "ok.delta", sha256: "A".repeat(64), size: 5 },
        { from: build - 1, file: "ok.delta", sha256: "a".repeat(64), size: size },
        7,
        null,
      ]));
    }
  }
  return { kind, outer, keys: [base64(PUBS[0]), base64(PUBS[1]), ...(rng.chance(0.7) ? [base64(PUBS[2])] : [])], build };
}

const taken = { words: 0, whys: new Set(), deltas: 0, offered: 0, refused: 0, deltaGiven: 0 };

test("app-release.ts: a desktop release's signed words, verified, refused and why, byte for byte", async () => {
  const rng = makeRng(10001);
  for (let i = 0; i < 700; i++) {
    const { kind, outer, keys } = feedOf(rng);
    const asked = rng.chance(0.2) ? rng.pick(KINDS) : kind;
    const nowSec = rng.chance(0.3) ? undefined : rng.pick([1, 1800000000, 1900000001, 2000000000]);
    const ts = wire(release.desktopReleaseWords(wire(outer), asked, keys, nowSec));
    const pion = await rpc.ok("ar.words", { release: wire(outer), kind: asked, keys, ...(nowSec === undefined ? {} : { nowSec }) });
    assert.deepEqual(pion, ts, `case ${i}: ${JSON.stringify(outer).slice(0, 300)}`);
    counts.words++;
    if ("words" in ts) taken.words++;
    else taken.whys.add(ts.why.replace(/\(.*\)|[0-9.]+/g, ""));
  }
  // (the cases reach every way it goes: taken, and each reason it is not)
  assert.ok(taken.words >= 150, `words taken: ${taken.words}`);
  assert.ok(taken.whys.size >= 10, `reasons: ${[...taken.whys].join(" | ")}`);
  // a key that is not 32 bytes, or not base64, is no key; the ids of the release keys
  for (const k of ["", "AAAA", "%%%%", base64(new Uint8Array(31)), base64(new Uint8Array(33))]) {
    const { outer } = feedOf(makeRng(1));
    assert.deepEqual(await rpc.ok("ar.words", { release: wire(outer), kind: "stillfail-desktop-win", keys: [k] }), wire(release.desktopReleaseWords(wire(outer), "stillfail-desktop-win", [k])));
    counts.words++;
  }
  const r = makeRng(3);
  for (let i = 0; i < 30; i++) {
    const raw = r.bytes(r.int(0, 40));
    assert.equal(await rpc.ok("ar.keyId", { rawHex: hex(raw) }), release.keyIdOf(raw));
    counts.words++;
  }
});

test("app-release.ts: a feed's deltas and the one from the build asking, whatever they are made of", async () => {
  const rng = makeRng(10002);
  for (let i = 0; i < 800; i++) {
    const { outer } = feedOf(rng);
    const conformed = rng.chance(0.8) ? outer : rng.pick([null, { size: "5" }, { size: 0 }, outer]);
    const signedRaw = rng.pick([undefined, undefined, null, { sha256: "a".repeat(64), size: 99 }, { sha256: "a".repeat(63), size: 99 }, outer.raw]);
    const ts = release.feedDeltas(wire(outer), wire(conformed), signedRaw === undefined ? undefined : wire(signedRaw));
    const args = { feed: wire(outer), release: wire(conformed), ...(signedRaw === undefined ? {} : { signedRaw: wire(signedRaw) }) };
    assert.deepEqual(await rpc.ok("ar.deltas", args), wire(ts), `deltas ${i}`);
    const from = rng.pick([...(ts.deltas.map((d) => d.from)), 1, 2]);
    assert.deepEqual(await rpc.ok("ar.deltaFrom", { ...args, version: from }), wire(release.deltaFrom(ts, from)), `deltaFrom ${i}`);
    counts.deltas += 2;
    if (ts.deltas.length > 0) taken.deltas++;
  }
  assert.ok(taken.deltas >= 50, `feeds with deltas offered: ${taken.deltas}`);
});

test("asks.ts: a feed read is what app.update offers, refuses or keeps, as Asks.update says it", async () => {
  const rng = makeRng(10013);
  const platforms = ["win", "win-arm64", "mac", "linux", "linux-arm64", "android", "win/beta", "win-arm64/beta", "mac/beta"];
  for (let i = 0; i < 900; i++) {
    const { outer, keys, build, kind } = feedOf(rng);
    const own = { "stillfail-desktop-win": ["win", "win/beta"], "stillfail-desktop-mac": ["mac", "mac/beta"], "stillfail-desktop-linux": ["linux", "linux-arm64"] }[kind];
    const machine = String(outer.file ?? "").includes("arm64-win") ? ["win-arm64", "win-arm64/beta"] : own;
    const platform = rng.chance(0.6) && machine.length > 0 ? rng.pick(machine) : rng.pick(platforms);
    const froms = (outer.deltas ?? []).map((d) => d?.from).filter((x) => typeof x === "number" && x > 0);
    const version = froms.length > 0 && rng.chance(0.6) ? rng.pick(froms) : rng.pick([build - 1, build, 1]);
    const time = rng.pick([1_700_000_000_000, 1_900_000_000_500, 2_100_000_000_000]);
    const host = new FakeHost(new TestTime(time));
    const body = rng.chance(0.05) ? rng.pick([[], "x", 5]) : outer;
    host.onFetch(() => jsonResponse(200, body));
    const asks = new Asks(host, () => Effect.succeed([]));
    const tsLater = await Effect.runPromise(asks.update(platform, version, false, false, keys));
    const tsNow = await Effect.runPromise(Effect.result(new Asks(host, () => Effect.succeed([])).update(platform, version, true, false, keys)));
    const pion = await rpc.ok("ask.update", { platform, raw: wire(body), keys, time, version });
    if (pion !== null && pion.refused === true) {
      assert.equal(tsLater, null, `refused ${i}`);
      assert.equal(tsNow._tag, "Failure", `refused now ${i}`);
      assert.equal(tsNow.failure.code, "app_update");
    } else {
      assert.deepEqual(pion, wire(tsLater), `update ${i}: ${platform} ${version} ${JSON.stringify(body).slice(0, 200)}`);
      if (pion !== null) taken.offered++;
      if (pion?.delta) taken.deltaGiven++;
    }
    if (pion?.refused) taken.refused++;
    counts.update++;
  }
  assert.ok(taken.offered >= 60 && taken.refused >= 60 && taken.deltaGiven >= 10, JSON.stringify(taken));
});

// ── the changelog ──

const LINES = ["新功能：加了一个按钮", "新增: 两个", "修复：  修好了", "改进：", "优化：　更快", "调整:换了位置", "移除：旧的", "随便说说", "修复", "Fix: in English"];
const PARTS = ["web", "desktop", "android", "station", "cloud", "ios"];

function changelogOf(rng) {
  const entries = [];
  let version = rng.int(9000, 12000);
  const day = 1_764_000_000;
  for (let i = rng.int(0, 260); i > 0; i--) {
    version -= rng.int(0, 3);
    const parts = PARTS.filter(() => rng.chance(0.3));
    const e = { version, text: LINES.filter(() => rng.chance(0.35)), parts, at: day - rng.int(0, 20) * 86400 + rng.int(0, 86399) };
    const odd = rng.int(0, 30);
    if (odd === 1) e.version = `${version}`;
    if (odd === 2) e.version = version + 0.5;
    if (odd === 3) e.text = "not a list";
    if (odd === 4) e.text = [5, null];
    if (odd === 5) e.parts = "web";
    if (odd === 6) delete e.at;
    if (odd === 7) e.at = 1.5;
    // (whole numbers past 2^53 and 2^63: written whole, as JavaScript writes them)
    if (odd === 8) e.version = rng.pick([2 ** 53 + 2, 2 ** 60, 2 ** 62 + 2 ** 40, 9007199254740993, 4611686018427387904]);
    entries.push(e);
  }
  const released = {};
  for (const p of ["web", "desktop", "android", "station", "windows", "macos"]) if (rng.chance(0.8)) released[p] = rng.int(version, version + 3000);
  return { entries, released };
}

function deviceOf(rng) {
  const app = rng.pick(["web", "desktop", "android", "ios", ""]);
  return { app, build: rng.chance(0.85) ? rng.int(9000, 13000) : null, platform: app === "desktop" ? rng.pick(["windows", "macos", null]) : null };
}

/// The TypeScript core's `Changelog` over a stood-in data, the device's record `record`.
function tsChangelog(record, now, offset, fetch) {
  const host = { nowMs: () => now, utcOffsetMin: () => offset, cloudOrigin: () => "https://cloud.test", beta: () => false, fetch: fetch ?? (() => Effect.fail(new Error("offline"))) };
  const data = {
    record: (_t, k) => record[k],
    put: (_t, k, v) => (record[k] = v),
    forgetRecord: (_t, k) => delete record[k],
  };
  return new Changelog(host, { invalidateAll() {} }, data);
}

test("changelog.ts: a change as each tab shows it, and the changelog as the page and the chats' list read it", async () => {
  const rng = makeRng(10004);
  for (let i = 0; i < 160; i++) {
    const lang = rng.pick(["zh", "en", "ja"]);
    setCurrent(lang);
    const feed = changelogOf(rng);
    const device = deviceOf(rng);
    const seen = rng.pick([undefined, null, device.build, (device.build ?? 0) - rng.int(1, 300), "x"]);
    for (let j = 0; j < 6; j++) {
      const entry = rng.pick(feed.entries.length > 0 ? feed.entries : [{ version: 1, text: ["a"], parts: [] }]);
      const tab = rng.pick([undefined, "web", "desktop", "android", "station", "cloud"]);
      const ts = item(entry, device.app, device.build, feed.released, tab);
      assert.deepEqual(await rpc.ok("cl.item", { entry, app: device.app, ...(device.build === null ? {} : { build: device.build }), released: feed.released, lang, ...(tab ? { tab } : {}) }), wire(ts), `item ${i}/${j}`);
      counts.item++;
    }
    const now = 1_764_000_000_000 + rng.int(-3, 3) * 86_400_000;
    const offset = rng.pick([0, 480, -300, 345]);
    const record = { device, ...(seen === undefined ? {} : { seen }), ...(rng.chance(0.9) ? { feed } : {}) };
    const cl = tsChangelog(record, now, offset);
    const asks = [{ news: true }, {}, { part: rng.pick(["web", "desktop", "station", "cloud", "nope"]) }, { limit: rng.pick([0, 1, 5, 30, 500]) }, { part: "android", limit: 3 }];
    for (const a of asks) {
      const ts = conform("ChangelogView", a.news ? cl.value(true) : cl.value(false, a.part ?? null, a.limit ?? 30));
      assert.ok("ok" in ts, JSON.stringify(ts));
      const pion = await rpc.ok("cl.value", { device: record.device, ...("seen" in record ? { seen: record.seen } : {}), ...("feed" in record ? { feed: record.feed } : {}), now, offset, lang, ...a });
      assert.deepEqual(pion, wire(ts.ok), `value ${i} ${JSON.stringify(a)}`);
      counts.value++;
    }
    const from = (device.build ?? 9000) - rng.int(0, 400);
    const to = from + rng.int(0, 600);
    const lines = await Effect.runPromise(cl.brings(from, to));
    const pion = await rpc.ok("cl.brings", { feed: record.feed, device: record.device, from, to, lang });
    assert.deepEqual(pion.lines, lines, `brings ${i}`);
    counts.brings++;
  }
  // a version past 2^53 named as JavaScript writes it: its shortest digits that read back, the rest zeros
  setCurrent("en");
  const big = makeRng(10007);
  for (let i = 0; i < 2000; i++) {
    const version = Math.floor(big.next() * 2 ** big.int(53, 70)) + big.pick([0, 1, 2 ** 40]);
    const entry = { version, text: ["a"], parts: ["web"] };
    assert.deepEqual(await rpc.ok("cl.item", { entry, app: "web", released: {}, lang: "en" }), wire(item(entry, "web", null, {})), `version ${version}`);
    counts.item++;
  }
  // a feed whose tabs would all list the same (none of its entries a change): this app's tab alone
  for (const feed of [{ entries: [] }, { entries: [{ version: "x", text: ["a"], parts: ["web"] }], released: {} }]) {
    setCurrent("zh");
    const cl = tsChangelog({ device: { app: "android", build: 5, platform: null }, feed }, 0, 0);
    assert.deepEqual(await rpc.ok("cl.value", { device: { app: "android", build: 5, platform: null }, feed, now: 0, offset: 0, lang: "zh" }), wire(conform("ChangelogView", cl.value()).ok));
    counts.value++;
  }
  // nothing read yet, and its read failed
  setCurrent("zh");
  const failing = tsChangelog({ device: { app: "web", build: 5, platform: null } }, 0, 0);
  assert.deepEqual(await rpc.ok("cl.value", { device: { app: "web", build: 5, platform: null }, now: 0, offset: 0, lang: "zh" }), wire(conform("ChangelogView", failing.value()).ok));
  await Effect.runPromise(failing.read());
  assert.deepEqual(await rpc.ok("cl.value", { device: { app: "web", build: 5, platform: null }, failed: true, now: 0, offset: 0, lang: "zh" }), wire(conform("ChangelogView", failing.value()).ok));
  counts.value += 2;
});

test("changelog.ts: what the device's host says it is, as the changelog keeps it", async () => {
  const rng = makeRng(10005);
  const agents = ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Mozilla/5.0 (X11; Linux x86_64)", ""];
  for (let i = 0; i < 120; i++) {
    const facts = {
      app: rng.pick(["web", "desktop", "android", "ios", 5, undefined]),
      build: rng.pick(["0.1.12345", " 0.1.77 ", "12", "0.1.x", "", "-5", "1.2.-3", "0.1.007", "9007199254740993", 12345, undefined]),
      userAgent: rng.pick([...agents, 7, undefined]),
    };
    const record = {};
    tsChangelog(record, 0, 0).device(facts);
    assert.deepEqual(await rpc.ok("cl.device", wire(facts)), wire(record.device), `device ${JSON.stringify(facts)}`);
    counts.device++;
  }
});

test("asks.ts: the buddies, a dev cloud, a picture's name and what is kept of the pictures", async () => {
  assert.deepEqual(await rpc.ok("ask.buddies", {}), wire(buddies()));
  for (const origin of ["http://127.0.0.1:8787", "http://localhost:1", "http://10.0.2.2:80", "http://localhost", "http://localhost:", "http://localhost:8a", "https://127.0.0.1:8787", "http://example.com:80", "http://127.0.0.1:87:87", ""]) {
    assert.equal(await rpc.ok("ask.devCloud", { origin }), devCloud(origin), origin);
    counts.pure++;
  }
  const rng = makeRng(10006);
  for (let i = 0; i < 40; i++) {
    const url = `https://p.test/${hex(rng.bytes(rng.int(0, 12)))}?中=${i}`;
    assert.equal(await rpc.ok("ask.pictureName", { url }), hex(sha256(utf8(url))));
    counts.pure++;
  }
  // what is kept of the pictures, read as `readKept` reads it (asks.ts as it is) and written as `#writeIndex` writes it
  const asksTs = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/asks.ts"), "utf8");
  const at = asksTs.indexOf("function readKept(");
  assert.ok(at > 0, "readKept found");
  const end = asksTs.indexOf("\n}\n", at) + 3;
  const w = asksTs.indexOf("  #writeIndex(kept: Kept)");
  assert.ok(w > 0, "#writeIndex found");
  const wBody = asksTs.slice(asksTs.indexOf("{", w) + 1, asksTs.indexOf("return Effect.ignore", w));
  const js = module.stripTypeScriptTypes(`type Kept = any;\n${asksTs.slice(at, end)}\nfunction writeIndex(kept: Kept) {${wBody} return kept; }\n`);
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const [readKept, writeIndex] = new Function("isObject", `${js}\nreturn [readKept, writeIndex];`)(isObject);
  for (const raw of [
    null,
    5,
    { kept: [["a", 5], ["b", "6"], [7, 1], "x", ["c", 3, "more"]], standIn: { x: "a", y: 5, z: "c", w: "gone" } },
    { kept: "no", standIn: [] },
    { kept: [["a", 1]], standIn: { a: "a" } },
    { kept: [["a", 1], ["b", 2]], standIn: { b: "a", c: "b", d: "a" } },
  ]) {
    assert.deepEqual(await rpc.ok("ask.readKept", { raw }), writeIndex(readKept(raw)), JSON.stringify(raw));
    counts.pure++;
  }
});
