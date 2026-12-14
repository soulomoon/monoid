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
import { Pion, nodeSql } from "./parity-b6d2-budgets-support.mjs";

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

test("made-key: every session-addressed topic in Pion protocol.pion matches the 9 routed session topics", () => {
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
    ["chat", "chatFeedback", "chatGpus", "chatJobs", "chatPeek", "chatRow", "chatSubchats", "chatWatch", "imageNear"],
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
    { prefs: { experimental: { board: true, cmdQuote: true } }, test: false, overview: { features: ["terminal"] } },
    {
      prefs: {
        chatPage: "nodes",
        experimental: { board: true, cmdQuote: true, projects: true, terminal: true, chatPage: true, farviewNative: true, bogus: "on" },
      },
      test: true,
      overview: { features: ["terminal", "projects"] },
    },
    { prefs: { experimental: { board: false, cmdQuote: null } }, test: true, overview: { features: [] } },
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
    { topic: "chatGpus", station: "ws/st1", session: "new:mk-1" },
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

test("workspaceMarks summary and full modes match field-for-field between Pion and TypeScript cores", async (ctx) => {
  // The Pion-only checkout has no TS test rig or its runtime dependencies. Keep the other view tests runnable.
  let modules;
  try {
    modules = await Promise.all([
      import("../../../client/core-ts/src/conform.ts"),
      import("../../../client/core-ts/src/i18n.ts"),
      import("../../../client/core-ts/src/protocol.ts"),
      import("../../../client/core-ts/src/shapes/schema.ts"),
      import("../../../client/core-ts/src/views/marks.ts"),
      import("../../../client/core-ts/test/views-rig.ts"),
    ]);
  } catch (e) {
    if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
    return ctx.skip(`client/core-ts packages not installed: ${e.message.split("\n")[0]}`);
  }
  const [{ conform }, { holdLanguage }, { parseTopic }, { TOPIC_SHAPES }, { failureOf }, rig] = modules;
  const { link: rigLink, prefs: rigPrefs, rows: rigRows, setup: rigSetup, ui: rigUi } = rig;
  holdLanguage();
  const EMAIL = "me@x.com";
  const baseRow = (id, thread, at) => ({
    id,
    session: id,
    thread,
    title: `${id} title`,
    agents: [{ key: id, connect: "c1", profile: "p1", runtime: "claude", model: "opus", effort: null, process: "cold", pending: 0, lastTurn: null }],
    last: null,
    unread: false,
    mine: true,
    lastActiveAt: at,
    connect: null,
    origin: null,
  });
  const waitingRow = (id, thread, seq, at) => {
    const r = baseRow(id, thread, at);
    const options = [{ label: "Ship", recommended: true }];
    const message = {
      seq,
      thread,
      ts: `9.${seq}`,
      authorKind: "agent",
      author: id,
      authorName: null,
      text: `${id} ready to ship?`,
      attachments: [],
      quotes: [],
      declared: null,
      createdAt: at,
      editedAt: null,
      options,
    };
    r.decision = { seq, options, card: { type: "options", options, assignee: EMAIL }, message, before: [] };
    r.unread = true;
    return r;
  };
  const failedRow = (id, thread, at, unread, ended = 1) => {
    const r = baseRow(id, thread, at);
    r.agents[0].lastTurn = { kind: "message", outcome: "failed", detail: "auth: 401", startedAt: ended, endedAt: ended };
    r.unread = unread;
    return r;
  };
  const unreadRow = (id, thread, at, authorKind) => {
    const r = baseRow(id, thread, at);
    r.unread = true;
    r.last = { seq: thread * 10, authorKind };
    return r;
  };
  const insertChat = (sql, station, r, ord) => {
    const hasFailed = r.agents?.some((a) => a.lastTurn?.outcome === "failed");
    const hasDecision = r.decision != null;
    const tone = hasFailed ? "alert" : hasDecision ? "wait" : r.unread ? "done" : null;
    const asks = hasDecision ? 1 : 0;
    sql.run(
      "INSERT INTO chat (station, archived, id, ord, thread, session, last_active, unread, mine, tone, asks, json) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [station, r.id, ord, r.thread ?? null, r.session ?? r.id, r.lastActiveAt ?? 0, r.unread ? 1 : 0, r.mine ? 1 : 0, tone, asks, JSON.stringify(r)],
    );
  };

  const marksDir = mkdtempSync(join(tmpdir(), "marks-summary-parity-"));
  const pion = new Pion(parityBin);
  const sql = nodeSql(join(marksDir, "acct.db"));
  try {
    await pion.call(sql, "l5real.initPionDb", {}, false);
    const t = rigSetup();
    const now = t.host.nowMs();
    const f1 = failedRow("f1", 1, now - 1000, true, 100);
    const f2 = failedRow("f2", 2, now - 2000, false, 200);
    const k1 = waitingRow("k1", 3, 5, now - 1500);
    const k2 = waitingRow("k2", 6, 7, now - 1600);
    const u1 = unreadRow("u1", 4, now - 500, "agent");
    const q1 = baseRow("q1", 5, now - 3000);
    const u2 = unreadRow("u2", 12, now - 800, "person");
    const f2Key = failureOf("ws/st", f2);
    const prefsDoc = { workspace: "ws", failsGone: { ws: [f2Key] } };
    const outboxEntry = [{ id: "ob-1", text: "unsent draft", state: "failed", at: now - 400, uploads: [] }];
    const activeOutboxEntry = [{ id: "ob-2", text: "Approve", state: "queued", at: now - 300, uploads: [] }];

    const tsFullUi = rigUi();
    const tsSumUi = rigUi();
    t.subscribe(1, parseTopic({ topic: "workspaceMarks" }));
    t.subscribe(2, parseTopic({ topic: "workspaceMarks", summary: true }));
    await t.readAll([[tsFullUi, 1], [tsSumUi, 2]]);
    t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Home" }, { id: "wb", name: "Labs", emoji: "🧪" }, { id: "wc", name: "Quiet" }] }]);
    t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
    t.set({ topic: "workspace", workspace: "wb" }, { id: "wb", stations: [{ id: "lab", name: "lab", last_seen: null, version: null }] });
    t.set({ topic: "workspace", workspace: "wc" }, { id: "wc", stations: [{ id: "idle", name: "idle", last_seen: null, version: null }] });
    t.set(rigPrefs(), prefsDoc);
    t.set(rigLink("ws/st"), { state: "online" });
    t.set(rigLink("wb/lab"), { state: "online" });
    t.set(rigLink("wc/idle"), { state: "online" });
    t.data.putLocal("outbox", "ws/st", "5", outboxEntry);
    t.data.putLocal("outbox", "ws/st", "6", activeOutboxEntry);
    t.views.local.load();
    t.set(rigRows("ws/st"), [f1, f2, k1, k2, u1, q1]);
    t.set(rigRows("wb/lab"), [u2]);
    t.set(rigRows("wc/idle"), []);
    await t.readAll([[tsFullUi, 1], [tsSumUi, 2]]);

    sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", ["ws", JSON.stringify({ id: "ws", name: "Home", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] })]);
    sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", ["wb", JSON.stringify({ id: "wb", name: "Labs", emoji: "🧪", stations: [{ id: "lab", name: "lab", last_seen: null, version: null }] })]);
    sql.run("INSERT OR REPLACE INTO workspace (id, json) VALUES (?, ?)", ["wc", JSON.stringify({ id: "wc", name: "Quiet", stations: [{ id: "idle", name: "idle", last_seen: null, version: null }] })]);
    sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["ws/st", JSON.stringify({ id: "st", name: "studio" })]);
    sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["wb/lab", JSON.stringify({ id: "lab", name: "lab" })]);
    sql.run("INSERT OR REPLACE INTO station (address, kind, json) VALUES (?, 'overview', ?)", ["wc/idle", JSON.stringify({ id: "idle", name: "idle" })]);
    sql.run("INSERT OR REPLACE INTO account_doc (name, json) VALUES ('prefs', ?)", [JSON.stringify(prefsDoc)]);
    [f1, f2, k1, k2, u1, q1].forEach((r, idx) => insertChat(sql, "ws/st", r, idx));
    [u2].forEach((r, idx) => insertChat(sql, "wb/lab", r, idx));
    sql.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["ws/st", 5, JSON.stringify(outboxEntry)]);
    sql.run("INSERT INTO outbox (station, thread, json) VALUES (?, ?, ?)", ["ws/st", 6, JSON.stringify(activeOutboxEntry)]);

    await pion.call(sql, "budget.open", { workspace: "ws", station: "ws/st", email: EMAIL, sub: "u-me" });
    const sumRes = await pion.call(sql, "core.wire", { msg: { id: 101, subscribe: { topic: "workspaceMarks", summary: true } } });
    const fullRes = await pion.call(sql, "core.wire", { msg: { id: 102, subscribe: { topic: "workspaceMarks" } } });
    const extractVal = (ok) => (ok && "value" in ok ? ok.value : ok?.event?.value);
    const pionSum = extractVal(sumRes.ok);
    const pionFull = extractVal(fullRes.ok);
    const conformOk = (v) => {
      const r = conform(TOPIC_SHAPES.workspaceMarks, v);
      assert.ok("ok" in r, `conform failed: ${JSON.stringify(r)}`);
      return r.ok;
    };
    const tsFull = conformOk(tsFullUi.value);
    const tsSum = conformOk(tsSumUi.value);
    assert.deepEqual(conformOk(pionSum), pionSum);
    assert.deepEqual(conformOk(pionFull), pionFull);
    assert.deepEqual(pionFull, tsFull);
    assert.deepEqual(pionSum, tsSum);
    assert.deepEqual(pionSum.workspaces.ws.items, []);
    assert.equal(pionSum.workspaces.ws.itemCount, 5);
    assert.equal(pionSum.workspaces.ws.itemTone, "alert");
    assert.equal(pionSum.workspaces.ws.wait, 1);
    assert.equal(pionFull.workspaces.ws.itemCount, undefined);
    assert.equal(pionSum.workspaces.wb.itemCount, 1);
    assert.equal(pionSum.workspaces.wb.itemTone, "done");
    assert.equal(pionSum.workspaces.wc.itemCount, 0);
    assert.equal(pionSum.workspaces.wc.itemTone, undefined);
  } finally {
    await pion.close();
    sql.close();
    rmSync(marksDir, { recursive: true, force: true });
  }
});
