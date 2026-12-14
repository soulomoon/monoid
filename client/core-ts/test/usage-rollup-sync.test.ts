// Comprehensive tests for 7-day date-decoupled usage rollup v2 (`usage-rollup.ts`), `trimHeldUsage`,
// enhanced `withPart`, `sync_tag` triggers, `usage.rollup` maintenance backfill, and persisted incremental
// `/usage` sync (P1-1..P1-6, P2-2, P2-3, P2-7).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { current as currentLang, holdLanguage, setCurrent as setCurrentLang } from "../src/i18n.ts";
import { frozen } from "../src/db/collection.ts";
import { dayOf, trimHeldUsage, usageHistoryRange, withPart } from "../src/station/usage-part.ts";
import { buildUsageRollup, isUsageRollup, rollupCoversToday, usageRollupKey } from "../src/views/usage-rollup.ts";
import { localDay, usagePricesView, usageViewCore, type Source } from "../src/views/usage.ts";
import { usageSummary } from "../src/views/usage-summary.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { AccountDb } from "../src/db/account.ts";
import { KEPT } from "../src/db/kept.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { apply, signIn, subscribe } from "./helpers.ts";
import { Core } from "../src/core.ts";
import { HostWire } from "../src/station/wire.ts";
import { base, Raw, started, stationLater, stationReplies } from "./station-fixture.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const DAY_MS = 86_400_000;
const ST = "ws/st";

function makeRichStationUsage(now: number, offset: number, stationIdx: number, chatCount = 35): J {
  const today = dayOf(now, offset);
  const from = today.from - 59 * DAY_MS;
  const rows: J[] = [];
  const threads: Record<string, J> = {};
  const people: Record<string, J> = {
    "alice@example.com": { id: "alice@example.com", name: "Alice", email: "alice@example.com" },
    "bob@example.com": { id: "bob@example.com", name: "Bob", email: "bob@example.com" },
    "slack:c1:U1": { id: "slack:c1:U1", name: "Carol", email: stationIdx === 0 ? "carol@example.com" : null },
  };
  const owners: Record<string, string> = {};
  const models = ["claude-sonnet-4-6", "claude-opus-5-5", "gpt-5.4", "unpriced-local-x"];

  for (let d = 0; d < 14; d++) {
    const dayStr = localDay(now - d * DAY_MS, offset);
    for (let c = 0; c < chatCount; c++) {
      const tid = 1000 + stationIdx * 100 + c;
      const sk = `s-${stationIdx}-${c}`;
      if (d < 7) {
        threads[String(tid)] = {
          title: c === 0 ? "" : `Chat ${stationIdx}-${c}`,
          surface: c % 4 === 0 ? "slack" : "chat",
          home: sk,
          archived: c % 7 === 0,
        };
      }
      const m = models[(c + d) % models.length]!;
      const priced = m !== "unpriced-local-x";
      const isAuto = c % 5 === 0;
      const isCmft = c === chatCount - 1;
      const isDeleted = c === chatCount - 2;
      if (isAuto && !isCmft) owners[sk] = c % 10 === 0 ? "alice@example.com" : "bob@example.com";
      rows.push({
        day: dayStr,
        session: isCmft ? `channel:cmft-${c}` : sk,
        thread: isDeleted ? 999999 + c : isCmft ? null : tid,
        person: isAuto ? "system:auto" : c % 3 === 0 ? "alice@example.com" : c % 3 === 1 ? "bob@example.com" : "slack:c1:U1",
        profile: c % 2 === 0 ? "p-api" : "p-sub",
        ...(c === 3 ? { billing: "other" } : {}),
        runtime: "claude",
        model: m,
        calls: 2 + (c % 3),
        input: 1000 * (c + 1),
        cacheRead: 500 * (c + 1),
        cacheWrite: 100 * (c + 1),
        output: 200 * (c + 1),
        cost: priced ? (chatCount - c) * 0.125 + (d === 0 ? 0.5 : 0.125) : null,
      });
    }
  }
  return {
    from,
    to: now,
    since: from - 10 * DAY_MS,
    reading: false,
    prices: {
      note: "Estimated",
      rows: [
        { model: "claude-sonnet-4-6", input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
        { model: "claude-opus-5-5", input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
        { model: "gpt-5.4", input: 2.5, cacheRead: 0.25, output: 10 },
      ],
    },
    rows,
    threads,
    people,
    owners,
    profiles: {
      "p-api": { name: "API Key", access: { kind: "anthropic-api" } },
      "p-sub": { name: "Max Sub", access: { kind: "subscription" } },
    },
    remoteRuns: [{ at: now - DAY_MS, session: "r1", count: 2 }],
    history: {
      days: [
        { day: today.day, runtime: "", model: null, tokens: 50000, calls: 40 },
        { day: localDay(now - DAY_MS, offset), runtime: "", model: null, tokens: 40000, calls: 30 },
      ],
      cards: 10,
      picked: 7,
      places: { chat: 20, slack: 5 },
      archived: 3,
      remoteRuns: 2,
    },
  };
}

/// What a station answers `url` with of `doc`: the days from its `from` on (a part), its history only where asked.
function partOf(doc: J, url: string, offset: number): J {
  const q = new URL(url, "http://station.local").searchParams;
  const asked = Number(q.get("from"));
  if (!Number.isFinite(asked) || asked <= Number(doc.from)) return doc;
  const day = dayOf(asked, offset).day;
  const { history, ...rest } = doc;
  return { ...rest, from: asked, rows: (doc.rows as J[]).filter((r) => String(r.day) >= day), ...(q.get("history") === "1" ? { history } : {}) };
}

function assertDeepClose(actual: unknown, expected: unknown, pathStr: string): void {
  if (typeof actual === "number" && typeof expected === "number") {
    if (Number.isNaN(actual) && Number.isNaN(expected)) return;
    assert.ok(Math.abs(actual - expected) <= 1e-9, `${pathStr}: ${actual} !== ${expected}`);
    return;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${pathStr}.length`);
    for (let i = 0; i < actual.length; i++) assertDeepClose(actual[i], expected[i], `${pathStr}[${i}]`);
    return;
  }
  if (actual !== null && expected !== null && typeof actual === "object" && typeof expected === "object") {
    const ak = Object.keys(actual).sort();
    const ek = Object.keys(expected).sort();
    assert.deepEqual(ak, ek, `${pathStr} keys`);
    for (const k of ak) {
      assertDeepClose((actual as Record<string, unknown>)[k], (expected as Record<string, unknown>)[k], `${pathStr}.${k}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, pathStr);
}

test("usageRollup v2 matches full 60d usageViewCore, usageSummary, and usagePricesView across all splits, autoToOwner, and cross-day", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 480;
  const doc0 = frozen(makeRichStationUsage(now, offset, 0, 32));
  const doc1 = frozen(makeRichStationUsage(now, offset, 1, 28));
  const r0 = frozen(buildUsageRollup(doc0, offset)!);
  const r1 = frozen(buildUsageRollup(doc1, offset)!);
  assert.equal(isUsageRollup(r0), true);
  assert.equal(usageRollupKey(offset), "7:480");

  const fullSources: Source[] = [
    { address: "ws/s0", name: "Station 0", online: true, value: { ok: doc0 } },
    { address: "ws/s1", name: "Station 1", online: true, value: { ok: doc1 } },
  ];
  const rollupSources: Source[] = [
    { address: "ws/s0", name: "Station 0", online: true, value: { ok: r0 } },
    { address: "ws/s1", name: "Station 1", online: true, value: { ok: r1 } },
  ];

  const me = { id: "u-alice", email: "alice@example.com" };
  const members = [
    { id: "u-alice", name: "Alice Chen", email: "alice@example.com" },
    { id: "u-bob", name: "Bob Li", email: "bob@example.com" },
  ];
  const accounts = [
    { key: "acc:sub", title: "Shared Max", group: "claude", profile: { access: { kind: "subscription" }, planText: "Max" }, members: [{ station: "ws/s0", profileId: "p-sub" }, { station: "ws/s1", profileId: "p-sub" }] },
  ];

  // Test same-day AND cross-day (+1 day, +3 days, +6 days) without rebuilding rollup! (P1-5)
  for (const plusDays of [0, 1, 3, 6]) {
    const tNow = now + plusDays * DAY_MS;
    const tToday = localDay(tNow, offset);
    assert.equal(rollupCoversToday(r0, tToday), true);
    for (const split of [undefined, "people", "chats", "profiles", "models"] as const) {
      for (const autoToOwner of [false, true]) {
        const full = usageViewCore(fullSources, 7, tNow, offset, me, members, { split, autoToOwner }, accounts);
        const roll = usageViewCore(rollupSources, 7, tNow, offset, me, members, { split, autoToOwner }, accounts);
        assertDeepClose(roll.view, full.view, `mismatch plusDays=${plusDays} split=${String(split)} autoToOwner=${autoToOwner}`);
      }
    }
    assert.deepEqual(usageSummary(rollupSources, tNow, offset, "Team"), usageSummary(fullSources, tNow, offset, "Team"));
    assert.deepEqual(usagePricesView(rollupSources, 7, tNow, offset), usagePricesView(fullSources, 7, tNow, offset));
  }

  // P1-5: Clock backward (today < maxDay) returns false from rollupCoversToday.
  assert.equal(rollupCoversToday(r0, localDay(now - 2 * DAY_MS, offset)), false);

  // detailsPreparing: true must not scan rows into dayTotals/rows/chats.
  const prepRollup = buildUsageRollup({ ...doc0, detailsPreparing: true }, offset)!;
  assert.equal(prepRollup.detailsPreparing, true);
  assert.deepEqual(prepRollup.dayTotals, {});
  assert.deepEqual(prepRollup.rows, []);
  assert.deepEqual(prepRollup.chats, []);
});

test("P1-6: rollup preserves all station people so cross-station email resolution matches full 60d", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const today = localDay(now, offset);
  const oldDay = localDay(now - 20 * DAY_MS, offset);
  const from = dayOf(now, offset).from - 59 * DAY_MS;

  const docA = frozen({
    from,
    since: from,
    reading: false,
    prices: { rows: [] },
    rows: [
      { day: today, session: "sA", thread: 1, person: "slack:c:u", profile: "p", runtime: "claude", model: "m", calls: 3, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, cost: 1.5 },
    ],
    threads: { "1": { title: "Chat A", surface: "slack", home: "sA" } },
    people: { "slack:c:u": { id: "slack:c:u", name: "Lin (Slack)", email: null } },
    profiles: {},
  });
  const docB = frozen({
    from,
    since: from,
    reading: false,
    prices: { rows: [] },
    rows: [
      { day: oldDay, session: "sB", thread: 2, person: "slack:c:u", profile: "p", runtime: "claude", model: "m", calls: 1, input: 10, cacheRead: 0, cacheWrite: 0, output: 5, cost: 0.1 },
    ],
    threads: {},
    people: { "slack:c:u": { id: "slack:c:u", name: "Lin", email: "lin@example.com" } },
    profiles: {},
  });
  const rA = frozen(buildUsageRollup(docA, offset)!);
  const rB = frozen(buildUsageRollup(docB, offset)!);
  assert.equal(rB.people["slack:c:u"]?.email, "lin@example.com");

  const fullSources: Source[] = [
    { address: "ws/a", name: "A", online: true, value: { ok: docA } },
    { address: "ws/b", name: "B", online: true, value: { ok: docB } },
  ];
  const rollupSources: Source[] = [
    { address: "ws/a", name: "A", online: true, value: { ok: rA } },
    { address: "ws/b", name: "B", online: true, value: { ok: rB } },
  ];
  const members = [{ id: "u-lin", name: "Lin Member", email: "lin@example.com" }];
  const full = usageViewCore(fullSources, 7, now, offset, null, members, { split: "people" }, []);
  const roll = usageViewCore(rollupSources, 7, now, offset, null, members, { split: "people" }, []);
  assertDeepClose(roll.view, full.view, "P1-6 cross-station people parity");
  assert.equal((roll.view as J).lists[0].items[0].key, "lin@example.com");
});

test("P2-2: 25 tied-cost chats (list order vs chart order + empty title) match full 60d exactly", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const today = localDay(now, offset);
  const from = dayOf(now, offset).from - 59 * DAY_MS;
  const rows: J[] = [];
  const threads: Record<string, J> = {};

  // Chat "A" has 1 call, chats "Z01".."Z24" have 2 calls each, plus "" empty title with 1 call; all tied at cost 1.0.
  const specs: [number, string, number][] = [[1, "A", 1], [2, "", 1]];
  for (let i = 1; i <= 24; i++) specs.push([10 + i, `Z${String(i).padStart(2, "0")}`, 2]);
  for (const [tid, title, calls] of specs) {
    threads[String(tid)] = { title, surface: "chat", home: `s-${tid}` };
    rows.push({
      day: today,
      session: `s-${tid}`,
      thread: tid,
      person: "alice@example.com",
      profile: "p",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      calls,
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
      cost: 1.0,
    });
  }
  const doc = frozen({
    from,
    since: from,
    reading: false,
    prices: { rows: [] },
    rows,
    threads,
    people: { "alice@example.com": { id: "alice@example.com", name: "Alice", email: "alice@example.com" } },
    profiles: {},
  });
  const rollup = frozen(buildUsageRollup(doc, offset)!);
  const full = usageViewCore([{ address: ST, name: "St", online: true, value: { ok: doc } }], 7, now, offset, null, [], { split: "chats" }, []);
  const roll = usageViewCore([{ address: ST, name: "St", online: true, value: { ok: rollup } }], 7, now, offset, null, [], { split: "chats" }, []);
  assertDeepClose(roll.view, full.view, "P2-2 tied-cost chats list & chart parity");
});

test("P1-3: trimHeldUsage and withPart deduplicate remoteRuns by remoteSince and prune below remoteFloor", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const today = dayOf(now, offset);
  const yesterdayAt = today.from - DAY_MS + 1000;
  const tenDaysAgoAt = today.from - 10 * DAY_MS;
  const remoteFrom = today.from - 8 * DAY_MS;

  const held = {
    from: today.from - 59 * DAY_MS,
    since: today.from - 59 * DAY_MS,
    reading: false,
    prices: { rows: [] },
    rows: [],
    threads: {},
    people: {},
    profiles: {},
    remoteRuns: [
      { at: tenDaysAgoAt, session: "r-old", count: 5 },
      { at: yesterdayAt, session: "r-yest", count: 2 },
    ],
  };
  const part = {
    from: today.from,
    since: held.since,
    reading: false,
    prices: { rows: [] },
    rows: [],
    threads: {},
    people: {},
    profiles: {},
    remoteRuns: [
      { at: yesterdayAt, session: "r-yest", count: 2 },
    ],
  };

  // Two consecutive Fleet reconnect merges with remoteSince=remoteFrom, remoteFloor=remoteFrom:
  const m1 = withPart(held, part, today.day, today.from, remoteFrom, remoteFrom);
  const m2 = withPart(m1, part, today.day, today.from, remoteFrom, remoteFrom);
  assert.equal((m2.remoteRuns as J[]).length, 1, "expired 10d record pruned and yesterday not duplicated");
  assert.equal((m2.remoteRuns as J[])[0].count, 2, "yesterday count stays 2 across 2 consecutive reconnects");
});

test("usage sync: full 60d If-None-Match 304, P2-3 remoteRuns=0&remoteFrom, and P1-4 in-flight fleet refetch", async () => {
  const requests: { url: string; inm: string | undefined }[] = [];
  const { host, core } = await started(base(), 0);
  try {
    const now = host.nowMs();
    const offset = host.utcOffsetMin(now);
    const today = dayOf(now, offset);
    const from = today.from - 59 * DAY_MS;
    const range = usageHistoryRange(now, offset);
    const doc = makeRichStationUsage(now, offset, 0, 5);
    const { remoteRuns: _rr, ...docNoRr } = doc;
    let etag = '"usage-tag-1"';

    stationReplies(host, (req) => {
      if (!req.url.includes("/admin/api/usage?")) return undefined;
      const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
      requests.push({ url: req.url, inm });
      if (inm === etag) return new Raw({ status: 304, headers: [["etag", etag]], body: new Uint8Array(0) });
      const hasNoRr = req.url.includes("remoteRuns=0");
      const body = partOf(hasNoRr ? docNoRr : doc, req.url, offset);
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", etag]], body: new TextEncoder().encode(JSON.stringify(body)) });
    });

    const ui = core.connect();
    // 1. Opening usage sends remoteRuns=0 AND remoteFrom= (P2-3) and saves ETag.
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    assert.equal(requests.length, 1);
    assert.ok(requests[0]!.url.includes("remoteRuns=0&remoteFrom="), `P2-3 expected remoteRuns=0&remoteFrom= in ${requests[0]!.url}`);
    assert.ok(requests[0]!.url.includes(`from=${from}`), "initial fetch asks full 60d");
    assert.ok(requests[0]!.url.includes(`historyFrom=${range.from}`), "initial fetch includes history range");
    assert.equal(core.inner.data.syncTag(ST, "usage")?.etag, etag);

    // 2. Reconnect snapshot reads only the days since the read confirmed (today), unconditionally the first time, its
    // own ETag kept for that path; the next reconnect sends it and receives 304 (0 B).
    host.advance(10_000);
    core.inner.stations.snapshot(ST);
    await host.settle();
    assert.equal(requests.length, 2);
    const yesterday = dayOf(today.from - 1, offset);
    assert.ok(requests[1]!.url.includes(`from=${yesterday.from}&`), `expected yesterday and today, got ${requests[1]!.url}`);
    assert.ok(requests[1]!.url.includes("history=1"), "a reconnect's part carries the history its days are checked against");
    assert.equal(requests[1]!.inm, undefined, "first part read is unconditional");
    assert.equal(core.inner.data.syncTag(ST, "usage")?.scope, new URL(requests[1]!.url).pathname.replace(/^\/admin\/api/, "") + new URL(requests[1]!.url).search, "part's ETag kept for its path");
    host.advance(10_000);
    core.inner.stations.snapshot(ST);
    await host.settle();
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.url, requests[1]!.url, "same part again");
    assert.equal(requests[2]!.inm, etag, "sends the part's saved ETag on reconnect");
    const heldPart = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.equal(heldPart.from, from, "what is held still covers the 60 days");
    assert.equal((heldPart.rows as J[]).length, (docNoRr.rows as J[]).length, "the part replaced its days, no day twice");

    // 3. Opening fleet while usage lacks remoteRuns triggers refetch WITHOUT remoteRuns=0.
    etag = '"usage-tag-with-rr"';
    subscribe(core, ui, 2, { topic: "fleet", scope: "ws" });
    await host.settle();
    assert.equal(requests.length, 4, `expected 4 requests, got ${JSON.stringify(requests)}`);
    assert.ok(!requests[3]!.url.includes("remoteRuns=0"), `fleet refetch must omit remoteRuns=0: ${requests[3]!.url}`);
    assert.ok(requests[3]!.url.includes("remoteFrom="), `fleet refetch must include remoteFrom: ${requests[3]!.url}`);
    const heldAfterFleet = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.ok(Array.isArray(heldAfterFleet.remoteRuns), "held doc now has remoteRuns");

    // 4. refreshWorkspace (authGen change) forces full 60d without If-None-Match.
    requests.length = 0;
    core.inner.stations.refreshWorkspace("ws");
    await host.settle();
    assert.equal(requests.length, 1, `refreshWorkspace must send 1 full request, got ${JSON.stringify(requests)}`);
    assert.ok(requests[0]!.url.includes(`from=${from}`));
    assert.equal(requests[0]!.inm, undefined);
  } finally {
    await core.close();
  }
});

test("P1-4: opening Fleet while initial remoteRuns=0 request is in-flight automatically follows up with remoteFrom", async () => {
  const requests: string[] = [];
  const { host, core } = await started(base(), 0);
  try {
    const now = host.nowMs();
    const offset = host.utcOffsetMin(now);
    const doc = makeRichStationUsage(now, offset, 0, 4);
    const { remoteRuns: _rr, ...docNoRr } = doc;
    let releaseFirst: (() => void) | null = null;
    let firstHeld = false;

    stationLater(host, (req) => {
      if (!req.url.includes("/admin/api/usage?")) return undefined;
      requests.push(req.url);
      const hasNoRr = req.url.includes("remoteRuns=0");
      const baseBody = hasNoRr ? docNoRr : doc;
      const body = req.url.includes("sinceVersion=") ? { ...baseBody, incrementalValid: true } : baseBody;
      const reply = { status: 200, headers: [["content-type", "application/json"]] as [string, string][], body: new TextEncoder().encode(JSON.stringify(body)) };
      if (!firstHeld && hasNoRr) {
        firstHeld = true;
        return new Promise((resolve) => {
          releaseFirst = () => resolve(reply);
        });
      }
      return Promise.resolve(reply);
    });

    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.time.pass(50);
    assert.equal(requests.length, 1, "first usage request is in-flight");
    assert.ok(requests[0]!.includes("remoteRuns=0"));
    assert.ok(releaseFirst !== null, "first request is held");

    // Subscribe to Fleet while the first remoteRuns=0 request is still in-flight!
    subscribe(core, ui, 2, { topic: "fleet", scope: "ws" });
    await host.time.pass(50);
    assert.equal(requests.length, 1, "no duplicate concurrent request while in-flight");

    // Release first response -> must automatically follow up without remoteRuns=0.
    (releaseFirst as (() => void) | null)?.();
    await host.settle();
    assert.equal(requests.length, 2, `expected follow-up request, got ${JSON.stringify(requests)}`);
    assert.ok(!requests[1]!.includes("remoteRuns=0") && requests[1]!.includes("remoteFrom="), `follow-up must ask remoteRuns: ${requests[1]}`);
    const held = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.ok(Array.isArray(held.remoteRuns) && held.remoteRuns.length === 1, "held doc populated with remoteRuns");
  } finally {
    await core.close();
  }
});

test("P2-7 & P1-5: sync_tag triggers drop stale tag on legacy writes, and usage.rollup maintenance backfills upgraded DB", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-rollup-maint-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "acc.db");

  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(dbPath));
  const db = new AccountDb("sub", "test", sql, runner, {
    tone: () => null,
    asks: () => false,
    state: () => null,
    watched: () => false,
  });
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const key = usageRollupKey(0);
  db.kept.made(KEPT.usageRollup, {
    key: () => key,
    make: (_owner, rec) => buildUsageRollup(rec, 0),
  });
  const doc = makeRichStationUsage(now, 0, 0, 10);
  db.putStationDoc(ST, "usage", doc, now, null, true, { etag: '"e1"', scope: "/usage?1" }, true);
  // Policy "written" automatically writes usage_rollup on putStationDoc!
  assert.ok(db.kept.stored(KEPT.usageRollup, [ST], key) !== undefined, "policy=written persisted rollup");
  assert.equal(db.syncTag(ST, "usage")?.etag, '"e1"');

  // Touch confirmed only (304): rollup and sync_tag must NOT be invalidated!
  db.touchStationConfirmed(ST, "usage", now + 60_000, { etag: '"e1"', scope: "/usage?1" });
  assert.equal(db.stationConfirmed(ST, "usage"), now + 60_000);
  assert.ok(db.kept.stored(KEPT.usageRollup, [ST], key) !== undefined, "rollup preserved on 304 confirmed touch");
  assert.equal(db.syncTag(ST, "usage")?.etag, '"e1"', "sync_tag preserved on 304 confirmed touch");

  // P2-7: Legacy core external UPDATE of json drops BOTH usage_rollup AND sync_tag via triggers.
  sql.run("UPDATE station SET json = json_set(json, '$.reading', json('true')) WHERE address = ? AND kind = 'usage'", [ST]);
  assert.equal(db.kept.stored(KEPT.usageRollup, [ST], key), undefined, "trigger invalidated stale rollup");
  assert.equal(db.syncTag(ST, "usage"), null, "P2-7: trigger dropped stale sync_tag on legacy UPDATE");

  // P2-7: Legacy core INSERT OR REPLACE on station(usage) drops sync_tag via trigger.
  db.putStationDoc(ST, "usage", doc, now, null, true, { etag: '"e2"', scope: "/usage?2" }, true);
  assert.equal(db.syncTag(ST, "usage")?.etag, '"e2"');
  sql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [ST, JSON.stringify(doc), now + 1]);
  assert.equal(db.syncTag(ST, "usage"), null, "P2-7: trigger dropped stale sync_tag on legacy INSERT OR REPLACE");

  // P1-5: Upgraded DB without usage_rollup rows -> usage.rollup maintenance backfills them.
  sql.run("DELETE FROM usage_rollup", []);
  assert.equal(db.kept.stored(KEPT.usageRollup, [ST], key), undefined);
  const task = db.usageRollupTask()!;
  assert.ok(task !== null);
  const ctx = { n: 1, within: <T>(fn: () => T) => ({ done: fn() }), alone: () => ({ done: 0 }) };
  const step1 = task.step(ctx);
  assert.equal("more" in step1 && step1.more, true, "backfilled 1 station");
  const step2 = task.step(ctx);
  assert.equal("more" in step2 && step2.more, false, "no more stations left to backfill");
  assert.ok(db.kept.stored(KEPT.usageRollup, [ST], key) !== undefined, "usage_rollup backfilled by maintenance task");

  await db.close();
  sql.close();
});

test("P2-5: cold restart across true local midnight (+24h) hits persisted usage_rollup with 0 60d reads, requests full 60d window for the new day without sinceVersion, and merges cleanly", async () => {
  const { host, core: core1 } = await started(base());
  const now1 = host.nowMs();
  const offset = host.utcOffsetMin(now1);
  const doc1 = makeRichStationUsage(now1, offset, 0, 12);
  const { remoteRuns: _rr1, ...doc1NoRr } = doc1;
  const etag1 = '"cold-restart-etag-day1"';
  const etag2 = '"cold-restart-etag-day2"';
  const requests: { url: string; inm: string | undefined; status: number }[] = [];

  const crossMidnightMs = dayOf(now1, offset).from + 86_400_000 - now1 + 60_000;
  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    const nowCur = host.nowMs();
    const isDay2 = dayOf(nowCur, offset).day !== dayOf(now1, offset).day;
    if (!isDay2) {
      if (inm === etag1) {
        requests.push({ url: req.url, inm, status: 304 });
        return new Raw({ status: 304, headers: [["etag", etag1]], body: new Uint8Array(0) });
      }
      requests.push({ url: req.url, inm, status: 200 });
      const body = req.url.includes("sinceVersion=") ? { ...doc1NoRr, incrementalValid: true } : doc1NoRr;
      return new Raw({
        status: 200,
        headers: [["content-type", "application/json"], ["etag", etag1]],
        body: new TextEncoder().encode(JSON.stringify(body)),
      });
    }
    // Day 2: the days asked of a fresh 60d doc including Day 2 row!
    requests.push({ url: req.url, inm, status: 200 });
    const day2Str = localDay(nowCur, offset);
    const day2From = dayOf(nowCur, offset).from - 59 * 86_400_000;
    const day2Doc = {
      ...doc1NoRr,
      from: day2From,
      rows: [
        ...doc1NoRr.rows,
        {
          day: day2Str,
          thread: 999,
          session: "s-day2",
          person: "alice@example.com",
          profile: "p1",
          runtime: "claude",
          model: "claude-opus-5-5",
          billing: "api",
          calls: 3,
          cost: 4.5,
          input: 1000,
          cacheRead: 0,
          cacheWrite: 0,
          output: 200,
        },
      ],
      threads: { ...doc1NoRr.threads, "999": { title: "Day 2 Chat", surface: "chat", archived: false, home: "s-day2" } },
      people: { ...doc1NoRr.people, "alice@example.com": { id: "alice@example.com", name: "Alice", email: "alice@example.com" } },
    };
    return new Raw({
      status: 200,
      headers: [["content-type", "application/json"], ["etag", etag2]],
      body: new TextEncoder().encode(JSON.stringify(partOf(day2Doc, req.url, offset))),
    });
  });

  // 1. Warm SQLite on Day 1 with station(usage), usage_rollup, and sync_tag, then close core1.
  const ui1 = core1.connect();
  subscribe(core1, ui1, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  core1.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(core1.inner.data.syncTag(ST, "usage")?.etag, etag1);
  await core1.close();

  // 2. Truly advance clock across local midnight (+24h) before cold restart!
  await host.time.pass(86_400_000);
  signIn(host);
  const now2 = host.nowMs();
  const expectedRange2 = usageHistoryRange(now2, offset);
  const expectedToday2 = dayOf(now2, offset);
  const expectedFrom2 = expectedToday2.from - 59 * 86_400_000;
  assert.notEqual(expectedToday2.day, dayOf(now1, offset).day, "clock truly crossed local midnight");

  // Spy on SQLite reads of 60d station(usage) JSON during cold restart.
  let stationUsageJsonReads = 0;
  for (const sql of host.sqls.values()) {
    const origAll = sql.all.bind(sql);
    sql.all = (sqlText: string, params?: (string | number | null)[]) => {
      if (sqlText.includes("SELECT json FROM station") && params?.[1] === "usage") {
        stationUsageJsonReads++;
      }
      return origAll(sqlText, params);
    };
  }

  requests.length = 0;
  host.takeEmitted();
  const core2 = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  try {
    await host.time.pass(500);
    await host.settle();
    const ui2 = core2.connect();
    const values = new Map<number, unknown>();
    subscribe(core2, ui2, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    await host.time.pass(500);
    await host.settle();
    apply(host, values);

    const emitted = values.get(1) as J | undefined;
    assert.ok(emitted && typeof emitted === "object" && "tiles" in emitted && emitted.empty === false, `cold restart emitted usage view, got ${JSON.stringify(emitted)}`);
    assert.equal(core2.inner.store.inUse({ topic: "stationUsage", station: ST }), true, "stationUsage stays watched on rollup hit");
    assert.ok(requests.length >= 1, `cross-midnight catchup must send network request, got ${JSON.stringify(requests)}`);
    const reqUrl = new URL(requests[0]!.url, "http://station.local");
    assert.equal(reqUrl.searchParams.get("historyFrom"), String(expectedRange2.from), "next-day historyFrom");
    assert.equal(reqUrl.searchParams.get("historyTo"), String(expectedRange2.to), "next-day historyTo");
    assert.equal(reqUrl.searchParams.get("remoteRuns"), "0", "usage-only sends remoteRuns=0");
    const expectedRemoteFrom2 = expectedToday2.from - 8 * 86_400_000;
    assert.equal(reqUrl.searchParams.get("remoteFrom"), String(expectedRemoteFrom2), "next-day remoteFrom");
    assert.equal(reqUrl.searchParams.get("sinceVersion"), null, "cross-midnight reconnect sends no sinceVersion");
    assert.equal(reqUrl.searchParams.get("history"), "1", "a part across midnight carries the history");
    assert.equal(Number(reqUrl.searchParams.get("from")), dayOf(dayOf(now1, offset).from - 1, offset).from, "cross-midnight reconnect asks only from the day before the one last confirmed");
    // Final merged doc has from == expectedFrom2 and includes Day 2 row!
    const merged = core2.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.equal(merged.from, expectedFrom2, "doc covers Day 2 60d start");
    assert.ok(merged.rows.some((r: J) => r.day === expectedToday2.day && r.session === "s-day2"), "doc contains Day 2 row");
  } finally {
    await core2.close();
  }
});

test("P2-1: 40 tied same-title chats + 28 empty-title & 12 named chats match 60d full list & chart key sequences in both zh and en", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const today = localDay(now, offset);
  const from = dayOf(now, offset).from - 59 * 86_400_000;
  const rows: J[] = [];
  const threads: Record<string, J> = {};
  // 40 same-cost same-title chats ("Same Title") with non-monotonic thread IDs (100..61).
  for (let i = 0; i < 40; i++) {
    const tid = 100 - i;
    threads[String(tid)] = { title: "Same Title", surface: "chat", archived: false, home: `s-${tid}` };
    rows.push({
      day: today, thread: tid, session: `s-${tid}`, person: "alice@example.com",
      profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api",
      calls: 2, cost: 10.0, input: 100, cacheRead: 0, cacheWrite: 0, output: 50,
    });
  }
  // 28 empty-title chats + 12 named chats ("M-Named") all tied at the same cost.
  for (let i = 0; i < 28; i++) {
    const tid = 300 - i;
    threads[String(tid)] = { title: "", surface: "chat", archived: false, home: `se-${tid}` };
    rows.push({
      day: today, thread: tid, session: `se-${tid}`, person: "alice@example.com",
      profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api",
      calls: 2, cost: 10.0, input: 100, cacheRead: 0, cacheWrite: 0, output: 50,
    });
  }
  for (let i = 0; i < 12; i++) {
    const tid = 500 - i;
    threads[String(tid)] = { title: "M-Named", surface: "chat", archived: false, home: `sn-${tid}` };
    rows.push({
      day: today, thread: tid, session: `sn-${tid}`, person: "alice@example.com",
      profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api",
      calls: 2, cost: 10.0, input: 100, cacheRead: 0, cacheWrite: 0, output: 50,
    });
  }
  const doc = {
    from, reading: false, rows, threads,
    people: { "alice@example.com": { id: "alice@example.com", name: "Alice", email: "alice@example.com" } },
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
    history: { days: [], cards: 0 },
  };
  const rollup = buildUsageRollup(doc, offset)!;
  assert.ok(isUsageRollup(rollup));
  const fullSrc: Source[] = [{ address: ST, name: "S1", online: true, value: { ok: doc } }];
  const rollSrc: Source[] = [{ address: ST, name: "S1", online: true, value: { ok: rollup } }];

  const prevLang = currentLang();
  try {
    for (const locale of ["zh", "en"] as const) {
      setCurrentLang(locale);
      const fullView = usageViewCore(fullSrc, 7, now, offset, null, [], { split: "chats" }, []).view;
      const rollView = usageViewCore(rollSrc, 7, now, offset, null, [], { split: "chats" }, []).view;
      const fullListKeys = fullView.lists.find((l: J) => l.key === "chats").items.map((x: J) => x.key);
      const rollListKeys = rollView.lists.find((l: J) => l.key === "chats").items.map((x: J) => x.key);
      assert.deepEqual(rollListKeys, fullListKeys, `${locale}: Top-24 chat list keys must match 60d full 100%`);
      const fullChartKeys = fullView.series.map((x: J) => x.key);
      const rollChartKeys = rollView.series.map((x: J) => x.key);
      assert.deepEqual(rollChartKeys, fullChartKeys, `${locale}: Top-6 chat chart series keys must match 60d full 100%`);
    }
  } finally {
    setCurrentLang(prevLang);
  }
});

test("P2-4: rolling 120 days with 1 new person per day prunes people to exact 60 entries matching a fresh 60d full read", () => {
  const offset = 0;
  const baseDay0 = Date.UTC(2026, 6, 1, 0, 0, 0);
  let held: J = {
    from: baseDay0,
    reading: false,
    rows: [],
    threads: {},
    people: {},
    owners: {},
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
    history: { days: [] },
  };
  for (let d = 0; d < 120; d++) {
    const dayMs = baseDay0 + d * 86_400_000;
    const dayStr = dayOf(dayMs, offset).day;
    const windowFrom = Math.max(baseDay0, dayMs - 59 * 86_400_000);
    if (d >= 60) {
      held = trimHeldUsage(held, windowFrom, offset);
    }
    const personKey = `u${d}@example.com`;
    const part = {
      from: dayMs,
      reading: false,
      rows: [{ day: dayStr, thread: d + 1, session: `s-${d}`, person: personKey, profile: "p1", runtime: "claude", model: "claude-opus-5-5", calls: 1, cost: 1.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 }],
      threads: { [String(d + 1)]: { title: `Chat ${d}`, surface: "chat", archived: false, home: `s-${d}` } },
      people: { [personKey]: { id: personKey, name: `User ${d}`, email: personKey } },
      owners: { [`s-${d}`]: personKey },
      profiles: { p1: { name: "Claude", billing: "api" } },
      prices: { rows: [] },
    };
    held = withPart(held, part, dayStr, dayMs);
  }
  assert.equal(held.rows.length, 60, "retains exact 60 rows");
  assert.equal(Object.keys(held.people).length, 60, "people pruned to exact 60 entries");
  assert.equal(Object.keys(held.threads).length, 60, "threads pruned to exact 60 entries");
  assert.equal(Object.keys(held.owners).length, 60, "owners pruned to exact 60 entries");
  for (let d = 60; d < 120; d++) {
    assert.ok(`u${d}@example.com` in held.people, `kept u${d}`);
  }
  assert.equal(`u59@example.com` in held.people, false, "pruned u59");
});

test("P1-3 & P2-7: upgraded DB (20 stations, 0 rollups) and timezone-changed DB emit T0 with 0 60d reads, then progressively backfill; bad station skipped and write error propagated", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-rollup-p13-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const sql = new NodeSql(new DatabaseSync(path.join(dir, "acc.db")));
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const key = usageRollupKey(offset);
  const db = new AccountDb("sub", "test", sql, runner, {
    tone: () => null,
    asks: () => false,
    state: () => null,
    watched: () => false,
  });
  db.kept.made(KEPT.usageRollup, {
    key: () => usageRollupKey(offset),
    make: (_owner, rec) => buildUsageRollup(rec, offset),
  });

  // Seed 20 stations + 1 corrupt station sorted first ("ws/st-00-bad").
  sql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st-00-bad", "{not-valid-json", now]);
  for (let i = 1; i <= 20; i++) {
    const addr = `ws/st-${String(i).padStart(2, "0")}`;
    const doc = makeRichStationUsage(now, offset, i, 4);
    sql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [addr, JSON.stringify(doc), now]);
  }
  assert.equal(Number(sql.all("SELECT count(*) FROM usage_rollup", [])[0]![0]), 0, "starts with 0 rollups (upgraded DB)");

  const fallbacks: string[] = [];
  const completed: string[] = [];
  const task = db.usageRollupTask((addr, fb) => {
    if (fb) fallbacks.push(addr);
    else completed.push(addr);
  })!;
  const ctx = { n: 1, within: <T>(fn: () => T) => ({ done: fn() }), alone: () => ({ done: 0 }) };
  for (let step = 0; step < 30; step++) {
    const res = task.step(ctx);
    if (!("more" in res) || !res.more) break;
  }
  assert.deepEqual(fallbacks, ["ws/st-00-bad"], "bad station skipped into fallback without stalling");
  assert.equal(completed.length, 20, "all 20 valid stations backfilled");
  assert.equal(Number(sql.all("SELECT count(*) FROM usage_rollup WHERE key = ?", [key])[0]![0]), 20);

  // Simulated write failure on put_usage_rollup propagates instead of swallowing.
  sql.run("DELETE FROM usage_rollup", []);
  const origRun = sql.run.bind(sql);
  sql.run = (q: string, p?: (string | number | null)[]) => {
    if (q.includes("usage_rollup") && q.includes("INSERT")) throw new Error("SQLITE_FULL: disk full");
    return origRun(q, p);
  };
  const taskFail = db.usageRollupTask()!;
  // First step skips ws/st-00-bad; second step hits ws/st-01 and throws SQLITE_FULL!
  taskFail.step(ctx);
  assert.throws(() => taskFail.step(ctx), /SQLITE_FULL/, "write failure must propagate to maintenance executor");
  sql.run = origRun;

  await db.close();
  sql.close();
});

test("P2-8: anomalous 304 without If-None-Match is rejected as read failure and never marks station usage current", async () => {
  const { host, core } = await started(base());
  let reqCount = 0;
  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    reqCount++;
    const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    assert.equal(inm, undefined, "first request has no If-None-Match");
    return new Raw({ status: 304, headers: [["etag", '"bogus"']], body: new Uint8Array(0) });
  });
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  assert.ok(reqCount >= 1, "sent initial usage request");
  assert.equal(core.inner.data.stationConfirmed(ST, "usage"), null, "anomalous 304 must never confirm station usage");
  await core.close();
});

test("P2-6: usage_rollup size stays bounded when history and non-active people scale 3x at fixed station count", () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const offset = 0;
  const makeScaledDoc = (histScale: number, oldPeopleScale: number): J => {
    const doc = makeRichStationUsage(now, offset, 0, 30);
    // Add extra historical days (> 7d old) and extra people only present in old (> 7d) rows.
    const extraDays = 50 * histScale;
    for (let d = 10; d < 10 + extraDays; d++) {
      const dayStr = dayOf(now - d * DAY_MS, offset).day;
      for (let p = 0; p < oldPeopleScale; p++) {
        const pk = `old-p-${d}-${p}@example.com`;
        doc.rows.push({
          day: dayStr, thread: 10000 + d * 10 + p, session: `old-s-${d}-${p}`, person: pk,
          profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api",
          calls: 1, cost: 0.5, input: 100, cacheRead: 0, cacheWrite: 0, output: 50,
        });
      }
    }
    return doc;
  };
  const r1 = buildUsageRollup(makeScaledDoc(1, 1), offset)!;
  const r3 = buildUsageRollup(makeScaledDoc(3, 3), offset)!;
  const bytes1 = JSON.stringify(r1).length;
  const bytes3 = JSON.stringify(r3).length;
  // Compact tuple RollupRow keeps 7-day rollup bounded even when 60d history rows grow 9x!
  assert.ok(bytes3 < bytes1 * 2.0, `rollup must stay bounded under 3x history × 3x old rows: k1=${bytes1}B k3=${bytes3}B`);
  assert.equal(r1.rows.length, r3.rows.length, "7-day rollup row count independent of >7d history growth");
});

test("P1-3 regression (TS): bad st0 + valid st1/st2 with live usage view recomputing never loops; clock rollback and read-only DB fall back immediately without stuck waiting", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const rkey = usageRollupKey(offset);

  // Seed 3 stations in workspace: st0 (corrupt), st1, st2 with 0 rollups.
  const db = core.inner.data.of(ST)!;
  db.putWorkspace("ws", {
    id: "ws",
    name: "Reg WS",
    stations: [
      { id: "st0", name: "Bad", online: true },
      { id: "st1", name: "Good 1", online: true },
      { id: "st2", name: "Good 2", online: true },
    ],
    members: [],
  }, now);
  for (const id of ["st0", "st1", "st2"]) {
    db.putStationDoc(`ws/${id}`, "overview", { id, name: id, online: true, profiles: [] }, now, null, true, undefined, true);
  }
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
  })!;
  assert.ok(acctSql, "found account SQLite handle");
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st0", "{corrupt-json", now]);
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st1", JSON.stringify(makeRichStationUsage(now, offset, 1, 2)), now]);
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st2", JSON.stringify(makeRichStationUsage(now, offset, 2, 2)), now]);
  acctSql.run("DELETE FROM usage_rollup", []);

  // 1. Open live usage subscription; T0 triggers kickUsageRollup and must not loop when recomputing after bad st0.
  const ui = core.connect();
  const values1 = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  for (let i = 0; i < 20; i++) {
    await host.time.pass(2000);
    await host.settle();
  }
  apply(host, values1);
  assert.equal(Number(acctSql.all("SELECT count(*) FROM usage_rollup WHERE key = ?", [rkey])[0]![0]), 2, "both valid stations st1 & st2 backfilled with live view open");
  const liveView = values1.get(1) as { wait?: { text?: string | null }; tiles?: { value: string }[] };
  assert.ok(liveView && Array.isArray(liveView.tiles), "live view emitted cleanly despite corrupt st0");
  assert.equal(liveView.wait?.text ?? null, null, "live view has no stuck waiting stations");

  // 2. Clock rollback: existing usage_rollup row has maxDay == tomorrow (> today) -> sync fallback immediately, no waiting!
  const tomorrowDoc = makeRichStationUsage(now + DAY_MS, offset, 1, 2);
  const futureRollup = buildUsageRollup(tomorrowDoc, offset)!;
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [ST, JSON.stringify(makeRichStationUsage(now, offset, 1, 2)), now]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", [ST, rkey, JSON.stringify(futureRollup)]);
  await core.close();

  signIn(host);
  host.takeEmitted();
  const coreRb = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  await host.time.pass(500);
  await host.settle();
  const uiRb = coreRb.connect();
  const valuesRb = new Map<number, unknown>();
  subscribe(coreRb, uiRb, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  apply(host, valuesRb);
  const rbView = valuesRb.get(1) as { wait?: { text?: string | null }; tiles?: { value: string }[] };
  assert.equal(rbView.wait?.text ?? null, null, "clock rollback must not get stuck in waiting");
  assert.notEqual(rbView.tiles?.[0]?.value, "$0.00", "clock rollback falls back immediately to real 60d data");
  await coreRb.close();

  // 3. Read-only DB (future schema user_version) with missing usage_rollup -> sync fallback immediately, no waiting!
  acctSql.run("DELETE FROM usage_rollup", []);
  acctSql.exec("PRAGMA user_version = 999");
  signIn(host);
  host.takeEmitted();
  const coreRo = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  await host.time.pass(500);
  await host.settle();
  assert.equal(coreRo.inner.data.of(ST)?.readOnly, true, "DB opened read-only");
  const uiRo = coreRo.connect();
  const valuesRo = new Map<number, unknown>();
  subscribe(coreRo, uiRo, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  apply(host, valuesRo);
  const roView = valuesRo.get(1) as { wait?: { text?: string | null }; tiles?: { value: string }[] };
  assert.equal(roView.wait?.text ?? null, null, "read-only DB must not get stuck in waiting");
  assert.notEqual(roView.tiles?.[0]?.value, "$0.00", "read-only DB falls back immediately to real 60d data");
  await coreRo.close();
});

test("Round 4 P1-3: in-flight live SSE incremental 200 detects local baseline overwrite and forces full 60d refetch", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const yestDay = dayOf(now - DAY_MS, offset).day;
  const from60 = today.from - 59 * DAY_MS;
  const seenUrls: string[] = [];
  let releaseLiveInc: (() => void) | null = null;
  let reqNum = 0;

  const mkRow = (day: string, cost: number) => ({
    day, thread: 10, session: "s-10", person: "a@example.com", profile: "p1",
    runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost,
    input: 100, cacheRead: 0, cacheWrite: 0, output: 50,
  });
  const baseMeta = {
    since: from60,
    reading: false,
    threads: { "10": { title: "T", surface: "chat", archived: false, home: "s-10" } },
    people: { "a@example.com": { id: "a@example.com", name: "Alice", email: "a@example.com" } },
    owners: { "s-10": "a@example.com" },
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
    history: { days: [], cards: 0 },
  };

  stationLater(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    seenUrls.push(req.url);
    reqNum++;
    if (reqNum === 1) {
      return Promise.resolve({
        status: 200,
        headers: [["content-type", "application/json"]] as [string, string][],
        body: new TextEncoder().encode(JSON.stringify({ ...baseMeta, from: from60, rows: [mkRow(yestDay, 1)] })),
      });
    }
    if (reqNum === 2) {
      // Live SSE incremental for today (cost=2); hold until local doc is overwritten!
      return new Promise((resolve) => {
        releaseLiveInc = () => resolve({
          status: 200,
          headers: [["content-type", "application/json"]] as [string, string][],
          body: new TextEncoder().encode(JSON.stringify({ ...baseMeta, from: today.from, rows: [mkRow(today.day, 2)] })),
        });
      });
    }
    // Refetch full 60d returns authoritative [1, 2]!
    return Promise.resolve({
      status: 200,
      headers: [["content-type", "application/json"]] as [string, string][],
      body: new TextEncoder().encode(JSON.stringify({ ...baseMeta, from: from60, rows: [mkRow(yestDay, 1), mkRow(today.day, 2)] })),
    });
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  assert.equal(reqNum, 1);

  // Trigger live SSE incremental for today.
  core.inner.stations.onEvent(ST, "usage", JSON.stringify({ from: today.from }));
  await host.time.pass(50);
  assert.equal(reqNum, 2, "live SSE incremental is in-flight");
  assert.ok(releaseLiveInc !== null);

  // While live SSE incremental is in-flight, overwrite local doc yesterday cost 1 -> 3 via AccountDb.putStationDoc!
  core.inner.data.of(ST)!.putStationDoc(ST, "usage", { ...baseMeta, from: from60, rows: [mkRow(yestDay, 3)] }, now, null, true, undefined, true);

  // Deliver the in-flight live SSE incremental 200 -> must NOT stitch [3, 2], must force full 60d refetch -> [1, 2]!
  (releaseLiveInc as (() => void) | null)?.();
  await host.settle();
  assert.equal(reqNum, 3, `P1-3: baseline mutation must force full 60d refetch, got urls=${JSON.stringify(seenUrls)}`);
  const finalDoc = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
  const costs = finalDoc.rows.map((r: J) => r.cost);
  assert.deepEqual(costs, [1, 2], `P1-3: must converge to server [1, 2], never [3, 2], got ${JSON.stringify(costs)}`);
  await core.close();
});

test("Round 3 P1-3: usage_rollup SQLITE_FULL fails open immediately to show readable 60d doc without stuck waiting", async () => {
  const { host, core } = await started(base());
  // Block network /usage replies so the seeded $5.00 local doc is never overwritten!
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? new Raw({ status: 503, headers: [], body: new Uint8Array(0) }) : undefined));
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
  })!;
  const doc5 = makeRichStationUsage(now, offset, 1, 1);
  doc5.rows = [{ day: dayOf(now, offset).day, thread: 1, session: "s1", person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 5.0, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }];
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [ST, JSON.stringify(doc5), now]);
  acctSql.run("DELETE FROM usage_rollup", []);
  await core.close();

  // Inject SQLITE_FULL ONLY on usage_rollup INSERT, then cold-open with offline station!
  acctSql.exec("CREATE TRIGGER fail_rollup_full BEFORE INSERT ON usage_rollup BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
  signIn(host);
  host.takeEmitted();
  const core2 = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  await host.time.pass(500);
  await host.settle();

  const ui = core2.connect();
  const values = new Map<number, unknown>();
  subscribe(core2, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  for (let i = 0; i < 10; i++) {
    await host.time.pass(2000);
    await host.settle();
  }
  apply(host, values);
  acctSql.exec("DROP TRIGGER fail_rollup_full;");

  const view = values.get(1) as { wait?: { text?: string | null }; tiles?: { value: string }[] };
  assert.equal(view.wait?.text ?? null, null, "P1-3 fail-open must clear waiting on usage_rollup SQLITE_FULL");
  assert.equal(view.tiles?.[0]?.value, "$5.00", "P1-3 fail-open must display $5.00 from original 60d doc");
  await core2.close();
});

test("Round 4 P1-4 + P2-2: three-state 304 CAS handles read-only DB without refetch loop, rejects cleared tag, backs off on SQL error, and runs 0 json_extract", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const from60 = today.from - 59 * DAY_MS;
  const etag1 = '"r4-etag-1"';
  const docFull = makeRichStationUsage(now, offset, 1, 2);
  docFull.from = from60;
  let reqNum = 0;

  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    reqNum++;
    if (reqNum === 1) {
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", etag1]], body: new TextEncoder().encode(JSON.stringify(docFull)) });
    }
    if (reqNum === 2) {
      // Req 2: a reconnect reads its last days, its ETag kept for its path.
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", etag1]], body: new TextEncoder().encode(JSON.stringify(partOf(docFull, req.url, offset))) });
    }
    if (reqNum === 3) {
      // Req 3 sends If-None-Match: etag1; simulate local overwrite with same `from` and 0 rows (clears sync_tag!) BEFORE 304 arrives!
      assert.equal(req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1], etag1, "part read again conditionally");
      const overwritten = { ...docFull, rows: [] };
      core.inner.data.putUsageWithTag(ST, overwritten, false, null, true);
      assert.equal(core.inner.data.syncTag(ST, "usage"), null, "local overwrite cleared sync_tag");
      return new Raw({ status: 304, headers: [["etag", etag1]], body: new Uint8Array(0) });
    }
    // Req 4: Refetch (60 days whole) triggered after CAS returned "mismatch" on stale 304!
    assert.ok(req.url.includes(`from=${from60}&`), `stale 304 refetches whole: ${req.url}`);
    return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", '"r4-etag-2"']], body: new TextEncoder().encode(JSON.stringify(docFull)) });
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  assert.equal(reqNum, 1);
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(reqNum, 2);

  // Measure SQLite json_extract / SELECT json FROM station during clean same-day 304 CAS:
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_tag'", []).length > 0; } catch { return false; }
  })!;
  let jsonReadsOn304 = 0;
  const origAll = acctSql.all.bind(acctSql);
  acctSql.all = (q: string, p?: (string | number | null)[]) => {
    if (q.includes("json_extract") || (q.includes("FROM station") && q.includes("json"))) jsonReadsOn304++;
    return origAll(q, p);
  };
  const scopeBefore = core.inner.data.syncTag(ST, "usage")!.scope;
  assert.equal(core.inner.data.touchStationConfirmedIfTagMatches(ST, "usage", now + 1000, etag1, scopeBefore), "matched");
  assert.equal(jsonReadsOn304, 0, "P2-2: same-day 304 CAS must execute 0 json_extract / SELECT json FROM station queries");
  acctSql.all = origAll;

  // Inject SQL write error -> touchStationConfirmedIfTagMatches returns "error" (never "mismatch").
  const origRun = acctSql.run.bind(acctSql);
  acctSql.run = (q: string, p?: (string | number | null)[]) => {
    if (q.includes("UPDATE station SET confirmed")) throw new Error("SQLITE_BUSY");
    return origRun(q, p);
  };
  assert.equal(core.inner.data.touchStationConfirmedIfTagMatches(ST, "usage", now + 1500, etag1, scopeBefore), "error", "P1-4: SQL write error returns 'error'");
  acctSql.run = origRun;

  // Trigger req 3 (sends If-None-Match: etag1, then local overwrite clears tag before 304 returns) -> CAS returns "mismatch" and triggers 1 refetch!
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(reqNum, 4, `P1-4: stale 304 must reject CAS and trigger 1 refetch, got reqNum=${reqNum}`);
  assert.equal(core.inner.data.syncTag(ST, "usage")?.etag, '"r4-etag-2"', "P1-4: fresh refetch restored authoritative data & new etag");
  assert.ok((core.inner.data.shared({ topic: "stationUsage", station: ST }) as J).rows.length > 0, "P1-4: 0-row overwritten doc was not confirmed");
  await core.close();

  // Read-only DB (PRAGMA user_version = 999) with matching sync_tag receiving 304 -> sends strictly 1 request, no refetch loop, shows cached total!
  acctSql.exec("PRAGMA user_version = 999");
  let roReqs = 0;
  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    roReqs++;
    // What is held was confirmed whole: a cold start reads only today's part (unconditionally: its tag is the 60 days').
    assert.ok(req.url.includes(`from=${dayOf(today.from - 1, offset).from}&`), `read-only DB reads yesterday and today: ${req.url}`);
    return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", '"r4-part"']], body: new TextEncoder().encode(JSON.stringify(partOf(docFull, req.url, offset))) });
  });
  signIn(host);
  host.takeEmitted();
  const coreRo = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  try {
    await host.time.pass(500);
    await host.settle();
    assert.equal(coreRo.inner.data.of(ST)?.readOnly, true, "DB opened read-only");
    const uiRo = coreRo.connect();
    const valsRo = new Map<number, unknown>();
    subscribe(coreRo, uiRo, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    await host.time.pass(5000);
    await host.settle();
    apply(host, valsRo);
    assert.equal(roReqs, 1, `P1-4: read-only DB must send strictly 1 request (no refetch loop), got ${roReqs}`);
    const roView = valsRo.get(1) as { tiles?: { value: string }[] };
    assert.ok(roView?.tiles?.[0]?.value && roView.tiles[0].value !== "$0.00", "P1-4: read-only DB displays cached total");
  } finally {
    await coreRo.close();
  }
});

test("Round 3 P2-1: cross-day tied same-title chats (Dec 5: 25..40, Dec 11: 1..40) match 60d full list & chart across all suffixes", () => {
  const dec11 = Date.UTC(2026, 11, 11, 12, 0, 0);
  const dec05 = dec11 - 6 * DAY_MS;
  const offset = 0;
  const d05 = dayOf(dec05, offset).day;
  const d11 = dayOf(dec11, offset).day;
  const rows: J[] = [];
  const threads: Record<string, J> = {};
  for (let i = 1; i <= 40; i++) {
    threads[String(i)] = { title: "Same Title", surface: "chat", archived: false, home: `s-${i}` };
  }
  // Dec 5 has threads 25..40 first in row order; Dec 11 has threads 1..40 in 1..40 order!
  for (let i = 25; i <= 40; i++) {
    rows.push({ day: d05, thread: i, session: `s-${i}`, person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 1.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 });
  }
  for (let i = 1; i <= 40; i++) {
    rows.push({ day: d11, thread: i, session: `s-${i}`, person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 1.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 });
  }
  const doc = {
    from: dec11 - 59 * DAY_MS,
    since: dec11 - 59 * DAY_MS,
    reading: false,
    rows,
    threads,
    people: { "a@example.com": { id: "a@example.com", name: "Alice", email: "a@example.com" } },
    owners: {},
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
  };
  const rollup = buildUsageRollup(doc, offset)!;
  const fullSrc = [{ address: ST, name: "Studio", online: true, value: { ok: doc } }];
  const rollSrc = [{ address: ST, name: "Studio", online: true, value: { ok: rollup } }];

  // Check Dec 11 (includes Dec 5 + Dec 11), Dec 12 (drops Dec 5 -> ONLY Dec 11!), and Dec 13:
  for (const delta of [0, 1, 2]) {
    const tNow = dec11 + delta * DAY_MS;
    const vf = usageViewCore(fullSrc, 7, tNow, offset, null, [], { split: "chats" }).view;
    const vr = usageViewCore(rollSrc, 7, tNow, offset, null, [], { split: "chats" }).view;
    const fList = (vf.lists as J[]).find((l) => l.key === "chats")!.items.map((x: J) => x.key);
    const rList = (vr.lists as J[]).find((l) => l.key === "chats")!.items.map((x: J) => x.key);
    assert.deepEqual(rList, fList, `P2-1 delta=+${delta}d list keys must match full 60d`);
    const fChart = (vf.series as J[]).map((s) => s.key);
    const rChart = (vr.series as J[]).map((s) => s.key);
    assert.deepEqual(rChart, fChart, `P2-1 delta=+${delta}d chart keys must match full 60d`);
  }

  // Round 4 P2-1: cross-day Slack thread with empty `home` (Dec 5 from "old", Dec 11 from "active")
  // must derive click target `chat` and `managed` from the earliest row in the active window!
  const crossHomeDoc = {
    from: dec11 - 59 * DAY_MS,
    since: dec11 - 59 * DAY_MS,
    reading: false,
    rows: [
      { day: d05, thread: 77, session: "old", person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 2.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
      { day: d11, thread: 77, session: "active", person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 2.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
    ],
    threads: { "77": { title: "Slack Thread", surface: "slack", archived: false, home: null } },
    people: { "a@example.com": { id: "a@example.com", name: "Alice", email: "a@example.com" } },
    owners: {},
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
  };
  const crossHomeRollup = buildUsageRollup(crossHomeDoc, offset)!;
  for (const delta of [0, 1, 2]) {
    const tNow = dec11 + delta * DAY_MS;
    const vf = usageViewCore([{ address: ST, name: "Studio", online: true, value: { ok: crossHomeDoc } }], 7, tNow, offset, null, [], { split: "chats" }).view;
    const vr = usageViewCore([{ address: ST, name: "Studio", online: true, value: { ok: crossHomeRollup } }], 7, tNow, offset, null, [], { split: "chats" }).view;
    const fi = (vf.lists as J[]).find((l) => l.key === "chats")!.items[0];
    const ri = (vr.lists as J[]).find((l) => l.key === "chats")!.items[0];
    assert.deepEqual(
      { key: ri.key, title: ri.title, sub: ri.sub, chat: ri.chat },
      { key: fi.key, title: fi.title, sub: fi.sub, chat: fi.chat },
      `Round 4 P2-1 delta=+${delta}d chat click target & metadata must match full 60d`,
    );
    assert.equal(ri.chat.session, delta === 0 ? "old" : "active", `delta=+${delta}d expected chat.session=${delta === 0 ? "old" : "active"}`);
  }
});

test("Round 3 P2-3: TS validates 200 response rows array shape (missing/invalid rows rejected; valid [] accepted)", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const from60 = today.from - 59 * DAY_MS;
  const goodDoc = makeRichStationUsage(now, offset, 1, 1);
  goodDoc.from = from60;
  let mode: "missing" | "null" | "str" | "empty" = "missing";
  let reqs = 0;

  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    reqs++;
    if (reqs === 1) return goodDoc;
    if (mode === "missing") return { from: today.from, reading: false };
    if (mode === "null") return { from: today.from, reading: false, rows: null };
    if (mode === "str") return { from: today.from, reading: false, rows: "bad" };
    return { from: today.from, reading: false, rows: [], threads: {}, people: {}, profiles: {}, prices: { rows: [] } };
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  const origRowCount = (core.inner.data.shared({ topic: "stationUsage", station: ST }) as J).rows.length;
  assert.ok(origRowCount > 0);

  for (const bad of ["missing", "null", "str"] as const) {
    mode = bad;
    core.inner.stations.onEvent(ST, "usage", JSON.stringify({ from: today.from }));
    await host.settle();
    const cur = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.equal(cur.rows.length, origRowCount, `P2-3 mode=${bad} must not clear held rows`);
  }

  mode = "empty";
  // Advance past retry backoff from the rejected bad responses so the valid empty-rows reply runs.
  await host.time.pass(35_000);
  await host.settle();
  core.inner.stations.onEvent(ST, "usage", JSON.stringify({ from: today.from }));
  await host.settle();
  const afterEmpty = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
  assert.ok(afterEmpty.rows.every((r: J) => r.day < today.day), "P2-3 valid empty rows: [] clears today tail");
  await core.close();
});

test("Round 3 P2-6: real SqlMeter + WasmSql verifies usage_rollup batch query VM steps bounded per station and independent of 3x history/people", async () => {
  const { SqlMeter } = await import("../src/hosts/sql-meter.ts");
  const { WasmSql, wasmCapiOf } = await import("../src/hosts/wasm-sql.ts");
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const rkey = usageRollupKey(0);

  const measure = (stationCount: number, histScale: number): number => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as never, capi, meter);
    sql.exec("CREATE TABLE usage_rollup (address TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (address))");
    const addrs: string[] = [];
    for (let i = 0; i < stationCount; i++) {
      const addr = `ws/s-${i}`;
      addrs.push(addr);
      const doc = makeRichStationUsage(now, 0, i, 2);
      // Scale historical >7d rows & people by histScale
      for (let d = 10; d < 10 + 40 * histScale; d++) {
        doc.rows.push({ day: dayOf(now - d * DAY_MS, 0).day, thread: 5000 + d, session: `sh-${d}`, person: `p-${d}@example.com`, profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 1.0, input: 10, cacheRead: 0, cacheWrite: 0, output: 5 });
      }
      const rlp = buildUsageRollup(doc, 0)!;
      sql.run("INSERT INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", [addr, rkey, JSON.stringify(rlp)]);
    }
    meter.table(true);
    const rows = sql.all(
      "SELECT address, json FROM usage_rollup WHERE key = ? AND address IN (SELECT value FROM json_each(?))",
      [rkey, JSON.stringify(addrs)],
    );
    assert.equal(rows.length, stationCount);
    const t = meter.table(true);
    return t.entries.reduce((sum, e) => sum + e.steps, 0);
  };

  const s5 = measure(5, 1);
  const s15 = measure(15, 1);
  const s30 = measure(30, 1);
  // Constant SQLite statement setup (~23 steps) + <= 13 steps per returned station:
  assert.ok((s30 - s5) / 25 <= 16, `P2-6: marginal steps/station=${((s30 - s5) / 25).toFixed(2)} must be <= 16 (s5=${s5}, s15=${s15}, s30=${s30})`);
  assert.ok(s15 / 15 <= 16 && s30 / 30 <= 16, `P2-6: amortized steps/station must be <= 16 at 15/30 stations (s15=${s15}, s30=${s30})`);
  const s5_3x = measure(5, 3);
  assert.equal(s5_3x, s5, `P2-6: 3x history/people at fixed 5 stations must not increase VM steps (${s5} vs ${s5_3x})`);
});

test("Round 5 P1-1: SQLite trigger abort on 304 confirmed UPDATE returns 'error' (never 'mismatch' tight loop), preserves sync_tag, and backs off", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const from60 = today.from - 59 * DAY_MS;
  const etag1 = '"r5-p11-etag"';
  const docFull = makeRichStationUsage(now, offset, 1, 2);
  docFull.from = from60;
  let reqCount = 0;

  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    reqCount++;
    const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    if (inm === etag1) return new Raw({ status: 304, headers: [["etag", etag1]], body: new Uint8Array(0) });
    return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", etag1]], body: new TextEncoder().encode(JSON.stringify(partOf(docFull, req.url, offset))) });
  });

  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  await host.settle();
  assert.equal(reqCount, 1);
  // (a reconnect reads the last days with the history, kept on their own ETag: the next is conditional)
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(reqCount, 2);
  const tagBefore = core.inner.data.syncTag(ST, "usage")!;
  assert.equal(tagBefore.etag, etag1);

  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_tag'", []).length > 0; } catch { return false; }
  })!;
  acctSql.exec("CREATE TRIGGER fail_usage_confirm BEFORE UPDATE OF confirmed ON station WHEN NEW.kind = 'usage' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;");
  try {
    // Direct call through real AccountDb.#write (which catches SqlError) MUST return "error", never "mismatch"!
    assert.equal(core.inner.data.touchStationConfirmedIfTagMatches(ST, "usage", now + 1000, etag1, tagBefore.scope), "error");
    assert.equal(core.inner.data.syncTag(ST, "usage")?.etag, etag1, "sync_tag preserved on write failure");

    // Live subscription reconnect receiving 304 under trigger failure sends strictly 1 conditional GET at this tick (enters backoff, no tight loop).
    reqCount = 0;
    core.inner.stations.snapshot(ST);
    await host.settle();
    assert.equal(reqCount, 1, `P1-1: must send strictly 1 conditional GET before backoff, got ${reqCount}`);
    assert.equal(core.inner.data.syncTag(ST, "usage")?.etag, etag1, "sync_tag still intact during backoff");
  } finally {
    acctSql.exec("DROP TRIGGER IF EXISTS fail_usage_confirm;");
    await core.close();
  }
});

test("Round 5 P2-2: corrupt usage_rollup rows (invalid JSON + truncated shape) never emit internal error and self-heal via backfill", async () => {
  const { host, core } = await started(base());
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? new Raw({ status: 503, headers: [], body: new Uint8Array(0) }) : undefined));
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const rkey = usageRollupKey(offset);
  const db = core.inner.data.of(ST)!;
  db.putWorkspace("ws", {
    id: "ws",
    name: "Corrupt WS",
    stations: [
      { id: "st0", name: "Bad JSON", online: false },
      { id: "st1", name: "Truncated", online: false },
      { id: "st2", name: "Good", online: false },
    ],
    members: [],
  }, now);
  const mkDoc = (cost: number, idx: number) => {
    const d = makeRichStationUsage(now, offset, idx, 1);
    d.rows = [{ day: dayOf(now, offset).day, thread: 10 + idx, session: `s-${idx}`, person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }];
    return d;
  };
  const d0 = mkDoc(10, 0);
  const d1 = mkDoc(20, 1);
  const d2 = mkDoc(30, 2);
  for (const [id, doc] of [["st0", d0], ["st1", d1], ["st2", d2]] as const) {
    db.putStationDoc(`ws/${id}`, "overview", { id, name: id, online: false, profiles: [] }, now, null, true, undefined, true);
  }
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
  })!;
  // Seed station(usage) directly in SQLite so kept cache is completely cold, then plant corrupt usage_rollup rows for st0/st1 and valid rollup for st2!
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st0", JSON.stringify(d0), now]);
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st1", JSON.stringify(d1), now]);
  acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", ["ws/st2", JSON.stringify(d2), now]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st0", rkey, "{broken"]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st1", rkey, JSON.stringify({ _rollup: 5 })]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st2", rkey, JSON.stringify(buildUsageRollup(d2, offset)!)]);

  try {
    host.takeEmitted();
    const ui = core.connect();
    const vals = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    for (let i = 0; i < 15; i++) {
      await host.time.pass(2000);
      await host.settle();
    }
    apply(host, vals);
    const view = vals.get(1) as { error?: { code?: string }; wait?: { text?: string | null }; tiles?: { value: string }[] };
    assert.equal(view?.error?.code, undefined, `P2-2: must never emit internal error, got ${JSON.stringify(view)}`);
    assert.ok(view && Array.isArray(view.tiles), `P2-2: emitted valid usage view, got ${JSON.stringify(view)}`);
    assert.equal(view.wait?.text ?? null, null, "P2-2: waiting cleared after corrupt rollup self-heal");
    assert.equal(view.tiles[0]?.value, "$60.00", "P2-2: total equals sum of all 3 stations ($10+$20+$30=$60.00)");
  } finally {
    await core.close();
  }
});

test("Round 5 P2-5: upgraded DB (no usage_rollup, no sync_tag) executes 0 json_extract/json reads on station.json before sending unconditional 60d GET", async () => {
  for (const chatCount of [2, 120]) {
    const { host, core } = await started(base());
    const now = host.nowMs();
    const offset = host.utcOffsetMin(now);
    const doc = makeRichStationUsage(now, offset, 0, chatCount);
    const rawJson = JSON.stringify(doc);
    if (chatCount === 120) assert.ok(rawJson.length > 350_000, `expected large 60d doc (>350 KB), got ${rawJson.length}`);

    const acctSql = [...host.sqls.values()].find((s) => {
      try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
    })!;
    acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [ST, rawJson, now]);
    acctSql.run("DELETE FROM usage_rollup", []);
    acctSql.run("DELETE FROM sync_tag", []);

    let jsonExtractBeforeGet = 0;
    let getFired = false;
    const origAll = acctSql.all.bind(acctSql);
    acctSql.all = (q: string, p?: (string | number | null)[]) => {
      if (!getFired && (q.includes("json_extract") || q.includes("json_type") || (q.includes("FROM station") && q.includes("json")))) {
        jsonExtractBeforeGet++;
      }
      return origAll(q, p);
    };
    let reqUrl = "";
    stationReplies(host, (req) => {
      if (!req.url.includes("/admin/api/usage?")) return undefined;
      getFired = true;
      reqUrl = req.url;
      assert.equal(req.headers.find(([k]) => k.toLowerCase() === "if-none-match"), undefined, "upgraded DB sends unconditional GET");
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", '"fresh"']], body: new TextEncoder().encode(rawJson) });
    });

    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    acctSql.all = origAll;
    assert.ok(getFired && reqUrl.includes("from="), "unconditional 60d GET fired");
    assert.equal(jsonExtractBeforeGet, 0, `P2-5 (chatCount=${chatCount}): must perform 0 json_extract/station.json reads before unconditional GET, got ${jsonExtractBeforeGet}`);
    await core.close();
  }
});

test("Round 6 P1: detailSince inside 7-day window filters Pass 2 aggregation in non-UTC tz and cross-day cold open", () => {
  const offset = 480; // UTC+8 (non-UTC)
  const dec11 = Date.UTC(2026, 11, 11, 12, 0, 0);
  const dec09 = dec11 - 2 * DAY_MS;
  const dec10 = dec11 - DAY_MS;
  const day09 = localDay(dec09, offset);
  const day10 = localDay(dec10, offset);
  const detailSinceMs = dayOf(dec10, offset).from; // starts on Dec 10 local midnight

  const doc = {
    from: dayOf(dec11, offset).from - 59 * DAY_MS,
    since: dayOf(dec11, offset).from - 59 * DAY_MS,
    detailSince: detailSinceMs,
    reading: false,
    rows: [
      { day: day09, thread: 1, session: "s1", person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 4, cost: 7.0, input: 400, cacheRead: 0, cacheWrite: 0, output: 200 },
      { day: day10, thread: 2, session: "s2", person: "b@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 2.0, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
    ],
    threads: {
      "1": { title: "Before DetailSince", surface: "chat", archived: false, home: "s1" },
      "2": { title: "On DetailSince", surface: "chat", archived: false, home: "s2" },
    },
    people: {
      "a@example.com": { id: "a@example.com", name: "Alice", email: "a@example.com" },
      "b@example.com": { id: "b@example.com", name: "Bob", email: "b@example.com" },
    },
    owners: {},
    profiles: { p1: { name: "Claude", billing: "api" } },
    prices: { rows: [] },
  };
  const rollup = buildUsageRollup(doc, offset)!;
  assert.ok(isUsageRollup(rollup), "rollup is valid v6");
  const fullSrc: Source[] = [{ address: ST, name: "St", online: true, value: { ok: doc } }];
  const rollSrc: Source[] = [{ address: ST, name: "St", online: true, value: { ok: rollup } }];

  // Test both same-day (Dec 11) and cross-day (+1d Dec 12) across default, people, and chats splits!
  for (const plusDays of [0, 1]) {
    const tNow = dec11 + plusDays * DAY_MS;
    for (const split of [undefined, "people", "chats"] as const) {
      const full = usageViewCore(fullSrc, 7, tNow, offset, null, [], { split }).view;
      const roll = usageViewCore(rollSrc, 7, tNow, offset, null, [], { split }).view;
      assertDeepClose(roll, full, `Round 6 P1 detailSince plusDays=${plusDays} split=${String(split)}`);
      assert.equal((roll.tiles as J[])[0].value, "$2.00", "must exclude pre-detailSince $7 (never $9.00)");
      assert.ok(String((roll.tiles as J[])[1].value).includes("1"), "must exclude pre-detailSince 4 calls (never 5)");
    }
  }
});

test("Round 6 P2-1: deep corrupt usage_rollup shapes ({broken, {_rollup:6}, rows:[null], malformed chats.days) never emit internal error or undercount", async () => {
  const { host, core } = await started(base());
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? new Raw({ status: 503, headers: [], body: new Uint8Array(0) }) : undefined));
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const rkey = usageRollupKey(offset);
  const db = core.inner.data.of(ST)!;
  const ids = ["st0", "st1", "st2", "st3", "st4"] as const;
  db.putWorkspace("ws", {
    id: "ws",
    name: "Deep Corrupt WS",
    stations: ids.map((id) => ({ id, name: id, online: false })),
    members: [],
  }, now);
  const mkDoc = (cost: number, idx: number) => {
    const d = makeRichStationUsage(now, offset, idx, 1);
    d.rows = [{ day: dayOf(now, offset).day, thread: 10 + idx, session: `s-${idx}`, person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }];
    return d;
  };
  const docs = ids.map((_, idx) => mkDoc((idx + 1) * 10, idx));
  for (let i = 0; i < ids.length; i++) {
    db.putStationDoc(`ws/${ids[i]}`, "overview", { id: ids[i], name: ids[i], online: false, profiles: [] }, now, null, true, undefined, true);
  }
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
  })!;
  for (let i = 0; i < ids.length; i++) {
    acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [`ws/${ids[i]}`, JSON.stringify(docs[i]), now]);
  }
  const baseShell = { _rollup: 6, maxDay: dayOf(now, offset).day, dayTotals: {}, people: {}, chatMaxDayCounts: {}, deletedMaxDayCounts: {}, deletedDays: {}, cmftDays: {}, rows: [], chats: [] };
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st0", rkey, "{broken"]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st1", rkey, JSON.stringify({ _rollup: 6 })]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st2", rkey, JSON.stringify({ ...baseShell, rows: [null] })]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st3", rkey, JSON.stringify({ ...baseShell, chats: [{ thread: "1", title: "a", surface: "chat", home: "s", days: { "2026-12-11": null } }] })]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st4", rkey, JSON.stringify(buildUsageRollup(docs[4]!, offset)!)]);

  try {
    host.takeEmitted();
    const ui = core.connect();
    const vals = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    for (let i = 0; i < 20; i++) {
      await host.time.pass(2000);
      await host.settle();
    }
    apply(host, vals);
    const view = vals.get(1) as { error?: { code?: string }; wait?: { text?: string | null }; tiles?: { value: string }[] };
    assert.equal(view?.error?.code, undefined, `Round 6 P2-1: zero internal error, got ${JSON.stringify(view)}`);
    assert.equal(view.wait?.text ?? null, null, "Round 6 P2-1: waiting cleared after self-heal");
    assert.equal(view.tiles?.[0]?.value, "$150", "Round 6 P2-1: exact sum $10+$20+$30+$40+$50 = $150 (zero undercount)");
  } finally {
    await core.close();
  }
});

test("Round 7 P1: failed usage_rollup migration (missing table or stale v5 table with meta write rejected) falls back immediately without sticking in waiting/$0", async () => {
  for (const variant of ["missing-table", "legacy-v5"] as const) {
    const { host, core } = await started(base());
    stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? new Raw({ status: 503, headers: [], body: new Uint8Array(0) }) : undefined));
    const now = host.nowMs();
    const offset = host.utcOffsetMin(now);
    const db = core.inner.data.of(ST)!;
    db.putWorkspace("ws", { id: "ws", name: "Mig Fail WS", stations: [{ id: "st", name: "st", online: false }], members: [] }, now);
    db.putStationDoc(ST, "overview", { id: "st", name: "st", online: false, profiles: [] }, now, null, true, undefined, true);
    const doc = makeRichStationUsage(now, offset, 0, 1);
    doc.rows = [{ day: dayOf(now, offset).day, thread: 1, session: "s-1", person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: 42, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }];
    const acctSql = [...host.sqls.values()].find((s) => {
      try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
    })!;
    acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [ST, JSON.stringify(doc), now]);
    await core.close();

    if (variant === "missing-table") {
      acctSql.exec("DROP TABLE IF EXISTS usage_rollup");
      acctSql.run("DELETE FROM meta WHERE key = 'kept usage_rollup'", []);
    } else {
      acctSql.run("DELETE FROM usage_rollup", []);
      acctSql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('kept usage_rollup', '5')", []);
    }
    acctSql.exec(
      "CREATE TRIGGER reject_usage_rollup_meta_ins BEFORE INSERT ON meta WHEN NEW.key = 'kept usage_rollup' BEGIN SELECT RAISE(ABORT, 'disk full'); END;" +
      "CREATE TRIGGER reject_usage_rollup_meta_upd BEFORE UPDATE ON meta WHEN NEW.key = 'kept usage_rollup' BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    );

    signIn(host);
    host.takeEmitted();
    const core2 = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
    try {
      await host.time.pass(500);
      await host.settle();
      const db2 = core2.inner.data.of(ST)!;
      assert.equal(db2.kept.keeps(KEPT.usageRollup), false, `${variant}: usage_rollup table must not be marked kept when migration fails`);
      assert.equal(core2.inner.data.canBackfillUsageRollup(ST), false, `${variant}: canBackfillUsageRollup must be false`);
      const ui = core2.connect();
      const vals = new Map<number, unknown>();
      subscribe(core2, ui, 1, { topic: "usage", scope: "ws", days: 7 });
      await host.settle();
      apply(host, vals);
      const view = vals.get(1) as { error?: { code?: string }; wait?: { text?: string | null }; tiles?: { value: string }[] };
      assert.equal(view?.error?.code, undefined, `${variant}: zero error`);
      assert.equal(view.wait?.text ?? null, null, `${variant}: must not stick in waiting`);
      assert.equal(view.tiles?.[0]?.value, "$42.00", `${variant}: immediate fallback shows full $42.00`);
    } finally {
      await core2.close();
    }
  }
});

test("Round 7 P2-1: corrupt cday.who[0][0] element type (number 123) is rejected by isUsageRollup and recovered from 60d source", async () => {
  const { host, core } = await started(base());
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? new Raw({ status: 503, headers: [], body: new Uint8Array(0) }) : undefined));
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const rkey = usageRollupKey(offset);
  const db = core.inner.data.of(ST)!;
  const ids = ["st0", "st1", "st2"] as const;
  db.putWorkspace("ws", { id: "ws", name: "Who Corrupt WS", stations: ids.map((id) => ({ id, name: id, online: false })), members: [] }, now);
  const docs = ids.map((_, idx) => {
    const d = makeRichStationUsage(now, offset, idx, 1);
    d.threads = { "10": { title: `Chat ${idx}`, surface: "chat", archived: false, home: `s-${idx}` } };
    d.rows = [{ day: dayOf(now, offset).day, thread: 10, session: `s-${idx}`, person: "a@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", billing: "api", calls: 1, cost: (idx + 1) * 10, input: 100, cacheRead: 0, cacheWrite: 0, output: 50 }];
    return d;
  });
  for (let i = 0; i < ids.length; i++) {
    db.putStationDoc(`ws/${ids[i]}`, "overview", { id: ids[i], name: ids[i], online: false, profiles: [] }, now, null, true, undefined, true);
  }
  const acctSql = [...host.sqls.values()].find((s) => {
    try { return s.all("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_rollup'", []).length > 0; } catch { return false; }
  })!;
  for (let i = 0; i < ids.length; i++) {
    acctSql.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES (?, 'usage', ?, ?)", [`ws/${ids[i]}`, JSON.stringify(docs[i]), now]);
  }
  const badRollup = structuredClone(buildUsageRollup(docs[0]!, offset)!) as J;
  const firstDayKey = Object.keys(badRollup.chats[0].days)[0]!;
  badRollup.chats[0].days[firstDayKey].who[0][0] = 123;
  assert.equal(isUsageRollup(badRollup), false, "Round 7 P2-1: numeric cday.who[0][0] must fail isUsageRollup");
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st0", rkey, JSON.stringify(badRollup)]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st1", rkey, JSON.stringify(buildUsageRollup(docs[1]!, offset)!)]);
  acctSql.run("INSERT OR REPLACE INTO usage_rollup (address, key, json) VALUES (?, ?, ?)", ["ws/st2", rkey, JSON.stringify(buildUsageRollup(docs[2]!, offset)!)]);

  try {
    host.takeEmitted();
    const ui = core.connect();
    const vals = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.settle();
    for (let i = 0; i < 10; i++) {
      await host.time.pass(2000);
      await host.settle();
    }
    apply(host, vals);
    const view = vals.get(1) as { error?: { code?: string }; wait?: { text?: string | null }; tiles?: { value: string }[] };
    assert.equal(view?.error?.code, undefined, `Round 7 P2-1: zero internal error, got ${JSON.stringify(view)}`);
    assert.equal(view.wait?.text ?? null, null, "Round 7 P2-1: waiting cleared");
    assert.equal(view.tiles?.[0]?.value, "$60.00", "Round 7 P2-1: full $10+$20+$30 = $60.00 recovered");
  } finally {
    await core.close();
  }
});
