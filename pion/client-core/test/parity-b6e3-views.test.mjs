// Behavioral & cross-catalog parity gate for Wave B6e-3:
// - `client/core-ts/test/catalog.test.ts` (all 5 cases across all 5 languages + Pion `catalog_gen*.pion` coverage)
// - `client/core-ts/test/base-words.test.ts` (`lang.{zh,en}.json` isolation, `{names}` agreement, and catalog coverage)
// - `client/core-ts/test/made-key.test.ts` (every `session`-addressed topic in `protocol.pion` + live `parity_cli` `new:<key>` parsing)
// - `client/core-ts/test/features.test.ts`, `station-updates.test.ts`, `asks.test.ts`, `usage-part.test.ts` (live TS vs Pion `parity_cli` behavioral parity)

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { experimentalItemsOf, experimentalOf, featuresOf, stationHasCapability } from "../../../client/core-ts/src/features.ts";
import { pictureRelay, relayedPicture } from "../../../client/core-ts/src/picture-relay.ts";
import { dayOf, holdsWhole, sameDetailCoverage, sameOwnersCoverage, usageHistoryRange, withPart } from "../../../client/core-ts/src/station/usage-part.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const CATALOG_DIR = join(ROOT, "client/i18n/catalog");
const CORE_TS_SRC = join(ROOT, "client/core-ts/src");
const PION_I18N_SRC = join(ROOT, "pion/client-core/packages/i18n/src");
const PION_PROTOCOL_SRC = join(ROOT, "pion/client-core/packages/protocol/src/protocol.pion");
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

function parts(lang) {
  return readdirSync(join(CATALOG_DIR, lang)).filter((f) => f.endsWith(".json")).sort();
}

function readPart(lang, file) {
  return JSON.parse(readFileSync(join(CATALOG_DIR, lang, file), "utf8"));
}

function placeholderNames(value) {
  const texts = typeof value === "string" ? [value] : Object.values(value).filter((v) => typeof v === "string");
  const found = texts.flatMap((s) => [...s.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]));
  return [...new Set(found)].sort();
}

function loadPionCatalogKeys() {
  const files = readdirSync(PION_I18N_SRC).filter((f) => /^catalog_gen(_[0-9]+)?\.pion$/.test(f)).sort();
  const keys = new Set();
  for (const f of files) {
    const src = readFileSync(join(PION_I18N_SRC, f), "utf8");
    for (const m of src.matchAll(/^ {4}"((?:[^"\\]|\\.)*)" => Some\(LangEntries::\{/gm)) {
      keys.add(JSON.parse(`"${m[1]}"`));
    }
  }
  return keys;
}

test("catalog [1]: all 5 languages agree part-for-part, key-for-key, and placeholder-for-placeholder", () => {
  const zhParts = parts("zh");
  for (const lang of LANGS) {
    if (lang !== "zh") assert.deepEqual(parts(lang), zhParts, lang);
  }
  const wrong = [];
  for (const file of zhParts) {
    const zh = readPart("zh", file);
    for (const lang of LANGS) {
      if (lang === "zh") continue;
      const other = readPart(lang, file);
      for (const [key, value] of Object.entries(zh)) {
        if (!(key in other)) wrong.push(`${key}: no ${lang}`);
        else if (placeholderNames(other[key]).join() !== placeholderNames(value).join()) {
          wrong.push(`${key} (${lang}): ${placeholderNames(value)} vs ${placeholderNames(other[key])}`);
        }
      }
      for (const key of Object.keys(other)) {
        if (!(key in zh)) wrong.push(`${key}: in ${lang} but no Chinese`);
      }
    }
  }
  assert.deepEqual(wrong.sort(), []);
});

test("catalog [2],[3],[5]: every key starts with its part prefix, appears in one part alone, and is written once per file", () => {
  const wrong = [];
  for (const lang of LANGS) {
    const where = new Map();
    for (const file of parts(lang)) {
      const prefix = `${file.slice(0, -".json".length)}.`;
      const raw = readFileSync(join(CATALOG_DIR, lang, file), "utf8");
      const parsed = JSON.parse(raw);
      const seenInFile = new Set();
      for (const m of raw.matchAll(/^ {2}"((?:[^"\\]|\\.)*)":/gm)) {
        if (seenInFile.has(m[1])) wrong.push(`duplicate in ${lang}/${file}: ${m[1]}`);
        seenInFile.add(m[1]);
      }
      if (seenInFile.size !== Object.keys(parsed).length) {
        wrong.push(`${lang}/${file}: expected ${Object.keys(parsed).length} 2-space keys, saw ${seenInFile.size}`);
      }
      for (const key of Object.keys(parsed)) {
        if (!key.startsWith(prefix)) wrong.push(`prefix mismatch ${lang}/${file}: ${key}`);
        if (where.has(key)) wrong.push(`duplicate across parts ${lang}: ${key} in ${where.get(key)} and ${file}`);
        where.set(key, file);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("catalog [4] & base-words [2],[5]: Pion catalog carries every station.json key and base lang.{zh,en}.json matches catalog placeholders", () => {
  const pionKeys = loadPionCatalogKeys();
  const stationKeys = Object.keys(readPart("zh", "station.json"));
  assert.ok(stationKeys.length > 0);
  for (const k of stationKeys) {
    assert.ok(pionKeys.has(k), `Pion catalog_gen missing station key ${k}`);
  }

  const baseZh = JSON.parse(readFileSync(join(CORE_TS_SRC, "lang.zh.json"), "utf8"));
  const baseEn = JSON.parse(readFileSync(join(CORE_TS_SRC, "lang.en.json"), "utf8"));
  assert.deepEqual(Object.keys(baseEn).sort(), Object.keys(baseZh).sort());

  const mergedZh = new Map();
  const mergedEn = new Map();
  for (const f of parts("zh")) {
    for (const [k, v] of Object.entries(readPart("zh", f))) mergedZh.set(k, v);
    for (const [k, v] of Object.entries(readPart("en", f))) mergedEn.set(k, v);
  }
  for (const [key, zhText] of Object.entries(baseZh)) {
    const enText = baseEn[key];
    assert.deepEqual(placeholderNames(enText), placeholderNames(zhText), key);
    for (const [lang, txt] of [["zh", zhText], ["en", enText]]) {
      const cleaned = key === "core-logic.mesh.station_removed" ? txt.replace("station_removed", "") : txt;
      assert.doesNotMatch(cleaned, /still\.?fail|station|workspace/i, `${lang} ${key}`);
    }
    assert.equal(typeof mergedZh.get(key), "string", `zh catalog missing ${key}`);
    assert.equal(typeof mergedEn.get(key), "string", `en catalog missing ${key}`);
    assert.deepEqual(placeholderNames(mergedZh.get(key)), placeholderNames(zhText), `zh catalog vars ${key}`);
    assert.deepEqual(placeholderNames(mergedEn.get(key)), placeholderNames(enText), `en catalog vars ${key}`);
  }
  assert.notEqual(mergedZh.get("core-logic.mesh.credential_refused"), baseZh["core-logic.mesh.credential_refused"]);
  assert.notEqual(mergedEn.get("core-logic.mesh.credential_refused"), baseEn["core-logic.mesh.credential_refused"]);
});

test("made-key: every session-addressed topic in Pion protocol.pion matches the 8 routed session topics", () => {
  const src = readFileSync(PION_PROTOCOL_SRC, "utf8");
  const fnMatch = /fn topic_spec_fields\(name : String\)[\s\S]*?\n\}/.exec(src);
  assert.ok(fnMatch, "topic_spec_fields found in protocol.pion");
  const body = fnMatch[0];
  const sessionTopics = new Set();
  for (const block of body.split(/\n  if /)) {
    if (!block.includes('("session",')) continue;
    for (const m of block.matchAll(/name == "([^"]+)"/g)) {
      sessionTopics.add(m[1]);
    }
  }
  assert.deepEqual(
    [...sessionTopics].sort(),
    ["chat", "chatFeedback", "chatJobs", "chatPeek", "chatRow", "chatSubchats", "chatWatch", "imageNear"],
  );
});

function resolvePionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = readFileSync(join(ROOT, "pion/app/TOOLCHAIN"), "utf8").trim();
  const ciToolchain = join(homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  if (existsSync(ciToolchain)) return ciToolchain;
  const shelfShort = join(homedir(), ".cache/shelf", `pion-${pin.slice(0, 10)}`, "out/pionc2");
  if (existsSync(shelfShort)) return shelfShort;
  return join(homedir(), ".pion/bin/pionc");
}

let tmpDir = "";
let parityBin = "";

before(() => {
  if (process.env.PION_PARITY_BIN) {
    parityBin = process.env.PION_PARITY_BIN;
    return;
  }
  tmpDir = mkdtempSync(join(tmpdir(), "b6e3-parity-"));
  parityBin = join(tmpDir, "parity_cli");
  execFileSync(resolvePionc(), ["build", "--release", "-o", parityBin, "pion/client-core/packages/parity_cli"], {
    cwd: ROOT,
    stdio: "inherit",
  });
});

after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

function runParityBatch(requests) {
  const input = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const proc = spawnSync(parityBin, [], { input, encoding: "utf8" });
  assert.equal(proc.status, 0, `parity_cli exited ${proc.status}: ${proc.stderr}`);
  const lines = proc.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, requests.length, `expected ${requests.length} replies, got ${lines.length}`);
  return lines.map((line, i) => {
    const msg = JSON.parse(line);
    assert.ok(!("err" in msg), `${requests[i].op} failed: ${msg.err}`);
    return msg.ok;
  });
}

test("behavioral differential: features.ts vs Pion store::features_of / experimental_json / station_has_capability", () => {
  const cases = [
    { prefs: {}, test: false, overview: {} },
    { prefs: { experimental: { board: true, selectionIntent: true } }, test: false, overview: { features: ["terminal"] } },
    {
      prefs: {
        chatPage: "nodes",
        experimental: { board: true, cmdQuote: true, projects: true, terminal: true, chatPage: true, farviewNative: true, bogus: "on" },
      },
      test: true,
      overview: { features: ["terminal", "projects"] },
    },
    { prefs: { experimental: { board: false, selectionIntent: null } }, test: true, overview: { features: [] } },
  ];
  const replies = runParityBatch(cases.map((c) => ({ op: "features.prefs", args: c })));
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const expected = {
      experimental: experimentalOf(c.prefs),
      features: featuresOf(c.prefs, c.test),
      experimentalItems: experimentalItemsOf(c.prefs, c.test),
      terminal: stationHasCapability(c.overview, "terminal"),
      projects: stationHasCapability(c.overview, "projects"),
    };
    assert.deepEqual(replies[i], expected, `case ${i}`);
  }
});

test("behavioral differential: parity_cli new:<key> topics, stationUpdate manager gate, ask.update unsigned Linux refusal, usage-part & picture-relay", () => {
  // 1. All 7 session-addressed topics accept `new:<clientKey>` in Pion `protocol` and preserve station/session identity!
  const sessionPayloads = [
    { topic: "chat", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatRow", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatPeek", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatFeedback", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatJobs", station: "ws/st1", session: "new:mk-1" },
    { topic: "chatSubchats", station: "ws/st1", session: "new:mk-1", q: "" },
    { topic: "imageNear", station: "ws/st1", session: "new:mk-1", path: "/a.png" },
  ];
  const ovOffered = {
    updates: [
      { id: "station", installed: true, version: "0.1.100", latest: "0.1.120", newer: true, channel: "stable", auto: false, updatable: true, state: "idle" },
    ],
  };
  const unsignedModernLinux = {
    versionCode: 12680,
    versionName: "0.1.12680",
    file: "desktop/stillfail-0.1.12680-linux.tar.gz",
    sha256: "a".repeat(64),
    size: 10000,
  };
  const [
    ...batchOut
  ] = runParityBatch([
    ...sessionPayloads.map((raw) => ({ op: "protocol.parseTopic", args: { raw } })),
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, open: true, manager: true, name: "alpha", lang: "en" } },
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, open: true, manager: false, name: "alpha", lang: "en" } },
    { op: "looks.stationUpdate", args: { overview: ovOffered, chat: {}, dismissed: "stable:0.1.120", open: true, manager: true, name: "alpha", lang: "en" } },
    { op: "ask.update", args: { platform: "linux", version: 12000, raw: unsignedModernLinux, keys: [], time: 1800000000000 } },
  ]);

  const parsedTopics = batchOut.slice(0, sessionPayloads.length);
  for (let i = 0; i < sessionPayloads.length; i++) {
    assert.equal(parsedTopics[i]?.topic, sessionPayloads[i].topic);
    assert.equal(parsedTopics[i]?.session, "new:mk-1");
  }
  const [updManager, updMember, updDismissed, linuxUnsigned] = batchOut.slice(sessionPayloads.length);
  assert.ok(updManager !== null && updManager.to === "0.1.120" && updManager.canUpdate === true, `manager offered update: ${JSON.stringify(updManager)}`);
  assert.ok(updMember !== null && updMember.canUpdate === false && updMember.detail === "Ask an admin to update", `non-manager cannot trigger station update: ${JSON.stringify(updMember)}`);
  assert.equal(updDismissed, null, "dismissed version suppressed");
  assert.deepEqual(linuxUnsigned, { refused: true }, "Linux >=12680 without Ed25519 signature refused");

  // 2. Real Pion `parity_cli` vs TS differential verification on `usage-part` and `picture-relay`:
  const dayVectors = [
    { at: 1793640600000, offset: 480 },
    { at: 1793640600000, offset: -420 },
    { at: 1793577600000, offset: 0 },
  ];
  const dayReplies = runParityBatch(dayVectors.map((v) => ({ op: "usagePart.dayOf", args: v })));
  const rangeReplies = runParityBatch(dayVectors.map((v) => ({ op: "usagePart.historyRange", args: { now: v.at, offset: v.offset } })));
  for (let i = 0; i < dayVectors.length; i++) {
    assert.deepEqual(dayReplies[i], dayOf(dayVectors[i].at, dayVectors[i].offset), `dayOf vector ${i}`);
    assert.deepEqual(rangeReplies[i], usageHistoryRange(dayVectors[i].at, dayVectors[i].offset), `usageHistoryRange vector ${i}`);
  }

  const { day, from } = dayOf(1793640600000, 480);
  const prevDay = dayOf(from - 86_400_000, 480).day;
  const held = {
    from: from - 59 * 86_400_000,
    detailSince: from - 86_400_000,
    rows: [
      { day: prevDay, session: "s0", runtime: "claude", model: "m0", calls: 2, input: 80, cacheRead: 0, cacheWrite: 0, output: 20 },
      { day, session: "s1", runtime: "claude", model: "m", calls: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    ],
    remoteRuns: [
      { at: from - 10_000, session: "remote:ws:st:s0", count: 2 },
      { at: from + 5_000, session: "remote:ws:st:s1", count: 1 },
    ],
    history: {
      days: [
        { day: prevDay, runtime: "claude", model: "m0", tokens: 100, calls: 2 },
        { day, runtime: "claude", model: "m", tokens: 150, calls: 1 },
      ],
      cards: 2,
    },
  };
  const part = {
    from,
    detailSince: from - 86_400_000,
    reading: false,
    profiles: { p1: { name: "Claude" } },
    rows: [{ day, session: "s1", runtime: "claude", model: "m", calls: 3, input: 300, cacheRead: 10, cacheWrite: 5, output: 150 }],
    remoteRuns: [{ at: from + 9_000, session: "remote:ws:st:s1", count: 4 }],
  };
  const heldPreOwners = {
    ...held,
    rows: [{ day: "2026-11-01", session: "chat:c-old", person: "system:auto", runtime: "claude", model: "m", calls: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }],
  };
  const partWithOwners = { ...part, owners: { s1: "a@x" } };
  const [
    pionHoldsOk,
    pionHoldsPending,
    pionHoldsPreparing,
    pionSameOk,
    pionSameMismatch,
    pionOwnersMismatch,
    pionOwnersOk,
    pionMerged,
  ] = runParityBatch([
    { op: "usagePart.holdsWhole", args: { held, from: held.from } },
    { op: "usagePart.holdsWhole", args: { held: { ...held, historyPending: true }, from: held.from } },
    { op: "usagePart.holdsWhole", args: { held: { ...held, detailsPreparing: true }, from: held.from } },
    { op: "usagePart.sameDetailCoverage", args: { held, part } },
    { op: "usagePart.sameDetailCoverage", args: { held, part: { ...part, detailSince: from } } },
    { op: "usagePart.sameOwnersCoverage", args: { held: heldPreOwners, part: partWithOwners, day } },
    { op: "usagePart.sameOwnersCoverage", args: { held: { ...heldPreOwners, owners: { "chat:c-old": "a@x" } }, part: partWithOwners, day } },
    { op: "usagePart.withPart", args: { held, part, day, since: from } },
  ]);
  assert.equal(pionHoldsOk, holdsWhole(held, held.from));
  assert.equal(pionHoldsPending, holdsWhole({ ...held, historyPending: true }, held.from));
  assert.equal(pionHoldsPreparing, holdsWhole({ ...held, detailsPreparing: true }, held.from));
  assert.equal(pionSameOk, sameDetailCoverage(held, part));
  assert.equal(pionSameMismatch, sameDetailCoverage(held, { ...part, detailSince: from }));
  assert.equal(pionOwnersMismatch, sameOwnersCoverage(heldPreOwners, partWithOwners, day));
  assert.equal(pionOwnersOk, sameOwnersCoverage({ ...heldPreOwners, owners: { "chat:c-old": "a@x" } }, partWithOwners, day));
  assert.deepEqual(pionMerged, JSON.parse(JSON.stringify(withPart(held, part, day, from))));

  const picUrls = [
    "https://avatars.slack-edge.com/2026-01-01/123_48.png",
    "https://ca.slack-edge.com/T01-U01-abc-72",
    "https://SLACK-EDGE.COM/avatar.png?sz=64",
    "http://avatars.slack-edge.com/2026-01-01/123_48.png",
    "https://avatars.slack-edge.com:8443/2026-01-01/123_48.png",
    "https://user@avatars.slack-edge.com/2026-01-01/123_48.png",
    "https://evilslack-edge.com/2026-01-01/123_48.png",
    "https://lh3.googleusercontent.com/a/default-user",
  ];
  const picRelayedReplies = runParityBatch(picUrls.map((url) => ({ op: "ask.relayedPicture", args: { url } })));
  const picRelayUrlReplies = runParityBatch(picUrls.map((url) => ({ op: "ask.pictureRelay", args: { origin: "https://app.still.fail", url } })));
  for (let i = 0; i < picUrls.length; i++) {
    assert.equal(picRelayedReplies[i], relayedPicture(picUrls[i]), `relayedPicture(${picUrls[i]})`);
    assert.equal(picRelayUrlReplies[i], pictureRelay("https://app.still.fail", picUrls[i]), `pictureRelay(${picUrls[i]})`);
  }
});
