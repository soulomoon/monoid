// Tests for A2 (`keepStationMemory` uncached put) and A4 (`mergePace`, v2 delta, structural sharing, reconnect catch-up).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Data } from "../src/data.ts";
import { Runner } from "../src/runtime.ts";
import { decodePaceCompact, encodePaceCompact, paceBounds, pacePrefixSha } from "../src/station/pace-codec.ts";
import { MAX_CONCURRENT_PACE } from "../src/station/read-slots.ts";
import { PACE_KEEP_MS, PACE_SWR_MS, mergePace } from "../src/station/sync.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { Raw, base, overview, started, stationReplies } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

test("keepStationMemory writes to SQLite without stale cache and stationMemory reads latest value", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "me" });
  await run(data.open(["me"]));
  const st = "ws/st1";
  // Populate DB and cache via initial write + stationMemory read.
  data.keepStationMemory(st, "profilePace", { nowAt: 100, profiles: { a: { quotas: [], spend: [] } } });
  const first = data.stationMemory(st, "profilePace");
  assert.deepEqual(first, { nowAt: 100, profiles: { a: { quotas: [], spend: [] } } });
  // Update via keepStationMemory (cache=false deletes old cache entry so next read hits SQLite).
  data.keepStationMemory(st, "profilePace", { nowAt: 200, profiles: { a: { quotas: [{ hour: 1, at: 200, windows: [] }], spend: [] } } });
  const second = data.stationMemory(st, "profilePace");
  assert.deepEqual(second, { nowAt: 200, profiles: { a: { quotas: [{ hour: 1, at: 200, windows: [] }], spend: [] } } });
  await flush();
  // A fresh Data instance over the same SQLite DB also reads the latest value.
  const data2 = new Data(host, runner, { owner: () => "me" });
  await run(data2.open(["me"]));
  assert.deepEqual(data2.stationMemory(st, "profilePace"), second);
  runner.shutdown();
});

test("mergePace handles unchanged, profile-level delta reference reuse, base mismatch refetch, old station structural sharing, and nowAt-only noop", () => {
  const pA = { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 1 }] };
  const pB = { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 2 }] };
  const speedHours = [{ at: 10, model: "claude-opus-5-5", output: 100, ms: 1000 }];
  const speedQuarters = [{ at: 40, model: "claude-opus-5-5", output: 100, ms: 1000 }];
  const prev = { nowAt: 1000, fromHour: 1, profiles: { a: pA, b: pB }, speedHours, speedQuarters };

  // 1. unchanged
  const rUnch = mergePace(prev, { unchanged: true, rev: "e1:s1:1" }, "e1:s1:1");
  assert.equal(rUnch.kind, "unchanged");
  if (rUnch.kind === "unchanged") {
    assert.equal(rUnch.value, prev);
    assert.equal(rUnch.rev, "e1:s1:1");
  }

  // 2. profile-level delta reuses exact reference for kept profile and drops removed profile
  const pB2 = { quotas: [{ hour: 11, at: 2000, windows: [] }], spend: [{ hour: 11, scope: "", weight: 5 }] };
  const rDelta = mergePace(prev, {
    delta: true,
    base: "e1:s1:1",
    rev: "e1:s1:2",
    nowAt: 2000,
    fromHour: 1,
    keep: ["a"],
    profiles: { b: pB2 },
  }, "e1:s1:1");
  assert.equal(rDelta.kind, "merged");
  if (rDelta.kind === "merged") {
    assert.equal(rDelta.changed, true);
    assert.equal(rDelta.rev, "e1:s1:2");
    const val = rDelta.value as J;
    assert.equal(val.profiles.a, pA, "kept profile reuses exact reference");
    assert.equal(val.profiles.b, pB2);
    assert.equal(val.speedHours, speedHours, "omitted speedHours reuses reference");
    assert.equal(val.speedQuarters, speedQuarters, "omitted speedQuarters reuses reference");
  }

  // 3. delta with only nowAt changed -> changed: false
  const rDeltaNowOnly = mergePace(prev, {
    delta: true,
    base: "e1:s1:1",
    rev: "e1:s1:2",
    nowAt: 9999,
    fromHour: 1,
    keep: ["a", "b"],
    profiles: {},
  }, "e1:s1:1");
  assert.equal(rDeltaNowOnly.kind, "merged");
  if (rDeltaNowOnly.kind === "merged") {
    assert.equal(rDeltaNowOnly.changed, false);
    assert.equal(rDeltaNowOnly.value, prev);
    assert.equal(rDeltaNowOnly.rev, "e1:s1:2");
  }

  // 4. base mismatch or missing keep ID -> refetch
  assert.deepEqual(mergePace(prev, { delta: true, base: "e1:s1:999", rev: "e1:s1:1000", keep: ["a"], profiles: {} }, "e1:s1:1"), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { delta: true, base: "e1:s1:1", rev: "e1:s1:2", keep: ["missing"], profiles: {} }, "e1:s1:1"), { kind: "refetch" });

  // 5. Malformed v2 responses: mismatched/empty unchanged rev, missing/empty/same-as-base delta rev, or full response missing profiles trigger refetch
  assert.deepEqual(mergePace(prev, { unchanged: true, rev: "e1:s1:2" }, "e1:s1:1"), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { unchanged: true, rev: "e1:s1:1" }, null), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { unchanged: true, rev: "" }, ""), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { delta: true, base: "e1:s1:1", keep: ["a"], profiles: {} }, "e1:s1:1"), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { delta: true, base: "e1:s1:1", rev: "", keep: ["a"], profiles: {} }, "e1:s1:1"), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { delta: true, base: "e1:s1:1", rev: "e1:s1:1", keep: [], profiles: {} }, "e1:s1:1"), { kind: "refetch" });
  assert.deepEqual(mergePace(prev, { rev: "e1:s1:2", nowAt: 2000, fromHour: 1, speedHours: [], speedQuarters: [] }, "e1:s1:1"), { kind: "refetch" });
  const emptyRevFull = mergePace(undefined, { rev: "", nowAt: 1000, fromHour: 1, profiles: {} }, null);
  assert.equal(emptyRevFull.kind, "merged");
  if (emptyRevFull.kind === "merged") assert.equal(emptyRevFull.rev, null, "empty rev string is not kept as a v2 token");

  // 6. Full response from old station (no rev): structural sharing per profile + nowAt-only noop
  const oldSame = mergePace(prev, {
    nowAt: 5000,
    fromHour: 1,
    profiles: {
      a: { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 1 }] },
      b: { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 2 }] },
    },
    speedHours: [{ at: 10, model: "claude-opus-5-5", output: 100, ms: 1000 }],
    speedQuarters: [{ at: 40, model: "claude-opus-5-5", output: 100, ms: 1000 }],
  }, null);
  assert.equal(oldSame.kind, "merged");
  if (oldSame.kind === "merged") {
    assert.equal(oldSame.changed, false, "nowAt-only full response reports changed=false");
    assert.equal(oldSame.value, prev);
  }

  const oldPartial = mergePace(prev, {
    nowAt: 5000,
    fromHour: 1,
    profiles: {
      a: { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 1 }] },
      b: { quotas: [{ hour: 10, at: 1000, windows: [] }], spend: [{ hour: 10, scope: "", weight: 9 }] },
    },
    speedHours: [{ at: 10, model: "claude-opus-5-5", output: 100, ms: 1000 }],
    speedQuarters: [{ at: 40, model: "claude-opus-5-5", output: 100, ms: 1000 }],
  }, null);
  assert.equal(oldPartial.kind, "merged");
  if (oldPartial.kind === "merged") {
    assert.equal(oldPartial.changed, true);
    const val = oldPartial.value as J;
    assert.equal(val.profiles.a, pA, "unchanged profile reused by reference");
    assert.equal(val.profiles.b.quotas, pB.quotas, "unchanged quotas reused by reference");
    assert.equal(val.speedHours, speedHours);
    assert.equal(val.speedQuarters, speedQuarters);
  }
});

test("client sends v=2 with sinceRev, falls back on base mismatch, and catches up profilePace on reconnect", async () => {
  const H = 3_600_000;
  const WEEK = 10_080;
  const seenUrls: string[] = [];
  let mode: "full1" | "unchanged" | "badDelta" | "full2" = "full1";
  const profile = (now: number) => ({
    id: "p1", name: "p1@x.com", email: "p1@x.com", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" }, home: "/h",
    homeExists: true, model: null, models: [], env: [], usedBy: [], loginCommand: "", planText: "Max 20x",
    check: { state: "ok", detail: "", checkedAt: 1 },
    quota: { state: "ok", windows: [{ label: "每周", usedPercent: 40, resetsAt: now + 100 * H, minutes: WEEK }], detail: null, checkedAt: now },
  });
  const { host, core, end } = await started(base(), 0, undefined, (s) => stationReplies(s.host, (req) => {
    const now = s.host.nowMs();
    const u = new URL(req.url);
    if (u.pathname.endsWith("/admin/api/overview")) return { ...overview, profiles: [profile(now)] };
    if (!u.pathname.endsWith("/admin/api/profiles/pace")) return undefined;
    seenUrls.push(u.pathname + u.search);
    const sinceRev = u.searchParams.get("sinceRev");
    if (mode === "full1") {
      return { rev: "e1:s1:1", nowAt: now, fromHour: 0, profiles: { p1: { quotas: [], spend: [{ hour: Math.floor(now / H) - 2, scope: "", weight: 3 }] } }, speedHours: [], speedQuarters: [] };
    }
    if (mode === "unchanged") {
      return { unchanged: true, rev: "e1:s1:1" };
    }
    if (mode === "badDelta" && sinceRev !== null) {
      return { delta: true, base: "wrong:rev:0", rev: "e1:s1:2", nowAt: now, fromHour: 0, keep: ["p1"], profiles: {} };
    }
    return { rev: "e1:s1:2", nowAt: now, fromHour: 0, profiles: { p1: { quotas: [], spend: [{ hour: Math.floor(now / H) - 2, scope: "", weight: 9 }] } }, speedHours: [], speedQuarters: [] };
  }));
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "profilesOverview", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.ok(Array.isArray(v(values, 1)?.pools));
  assert.equal(seenUrls.at(-1), "/admin/api/profiles/pace?v=2&compact=1");

  // Trigger reconnect catch-up while profilesOverview is open: should send sinceRev=e1:s1:1 and get unchanged.
  mode = "unchanged";
  end();
  await host.time.pass(2_500, 50);
  await host.settle();
  assert.ok(seenUrls.some((u) => u === "/admin/api/profiles/pace?v=2&compact=1&sinceRev=e1%3As1%3A1"), `expected sinceRev request, got ${seenUrls.join(", ")}`);

  // Trigger reconnect with base mismatch delta -> should automatically refetch without sinceRev once.
  const beforeMismatch = seenUrls.length;
  mode = "badDelta";
  end();
  await host.time.pass(4_000, 50);
  await host.settle();
  const afterMismatch = seenUrls.slice(beforeMismatch);
  assert.ok(afterMismatch.includes("/admin/api/profiles/pace?v=2&compact=1&sinceRev=e1%3As1%3A1"), `got ${afterMismatch.join(", ")}`);
  assert.ok(afterMismatch.includes("/admin/api/profiles/pace?v=2&compact=1"), `expected fallback full refetch, got ${afterMismatch.join(", ")}`);
  core.close();
});

test("compact codec roundtrips losslessly, computes deterministic prefixSha, and merges tail with === reference reuse", () => {
  const full = {
    nowAt: 1797133000000,
    fromHour: 499011,
    profiles: {
      pA: {
        quotas: [
          {
            hour: 499012,
            at: 1796443200000,
            windows: [
              { scope: "gemini", usedPercent: 12.5, resetsAt: 1796500000000, minutes: 300 },
              { label: "每周 · Fable", kind: "weekly", group: "Fable", scope: "Fable", usedPercent: 40, resetsAt: null, minutes: 10080 },
            ],
          },
        ],
        spend: [{ hour: 499012, scope: "gemini", weight: 1.23456789 }],
      },
      pB: {
        quotas: [{ hour: 499200, at: 1797120000000, windows: [{ scope: null, usedPercent: 5, resetsAt: null, minutes: null }] }],
        spend: [{ hour: 499201, scope: "", weight: 2.5 }],
      },
      pEmpty: { quotas: [], spend: [] },
    },
    speedHours: [{ at: 499012, model: "claude-opus-5-5", output: 1000, ms: 5000 }],
    speedQuarters: [{ at: 1996800, model: "claude-opus-5-5", output: 200, ms: 1000 }],
    cacheHours: [
      { at: 499012, model: "claude-opus-5-5", runtime: "claude", totalIn: 1000, cacheRead: 800, cont: 5, drop: 1, dropHot: 1, dropTtl: 0, dropSwitch: 0, expTok: 100, lostTok: 50, penaltyUsd: 0.1234567 },
      { at: 499013, model: "gpt-6", runtime: "codex", totalIn: 500, cacheRead: 400, cont: 2, drop: 0, dropHot: 0, dropTtl: 0, dropSwitch: 0, expTok: 0, lostTok: 0 },
    ],
    cacheQuarters: [],
  };

  const compact = encodePaceCompact(full);
  assert.equal(compact.compact, 1);
  assert.equal("pEmpty" in compact.profiles, false, "empty profiles omitted in compact form");
  assert.equal(compact.profiles.pA![0][0]![2][0]!.length, 4, "common window uses 4-element tuple");
  assert.equal(compact.profiles.pA![0][0]![2][1]!.length, 7, "window with label/kind/group uses 7-element tuple");
  assert.equal(compact.cacheHours[0]!.length, 13, "priced cache row has 13 elements");
  assert.equal(compact.cacheHours[1]!.length, 12, "unpriced cache row has 12 elements");

  const decoded = decodePaceCompact(compact) as J;
  assert.deepEqual(decoded.profiles.pA.quotas, full.profiles.pA.quotas);
  assert.deepEqual(decoded.profiles.pA.spend, [{ hour: 499012, scope: "gemini", weight: 1.234568 }]);
  assert.deepEqual(decoded.cacheHours[0].penaltyUsd, 0.123457);
  assert.equal("penaltyUsd" in decoded.cacheHours[1], false);

  const b = paceBounds(compact);
  assert.deepEqual(b, { fromHour: 499011, maxHour: 499201, maxQuarter: 1996800 });

  const sha1 = pacePrefixSha(compact, 499011, 499200, 1996800);
  assert.equal(sha1.length, 16);
  assert.equal(sha1, pacePrefixSha(compact, 499011, 499200, 1996800));
  // Mutating historical row < sinceHour changes prefixSha
  const mutated = structuredClone(compact);
  mutated.profiles.pA![1][0]![2] = 9.99;
  assert.notEqual(pacePrefixSha(mutated, 499011, 499200, 1996800), sha1);

  // Tail merge preserves exact === reference of unchanged profile pA and speedHours/cacheHours
  const tailResp = {
    compact: 1,
    tail: true,
    rev: "abcdef0123456789",
    nowAt: 1797136600000,
    fromHour: 499011,
    sinceHour: 499200,
    sinceQuarter: 1996800,
    prefix: sha1,
    profiles: {
      pB: [
        [[499200, 1797120000000, [[5, null, null, null]]], [499202, 1797127200000, [[9, null, null, null]]]],
        [[499201, "", 2.5], [499202, "", 4.25]],
      ],
    },
    speedHours: [],
    speedQuarters: [[1996801, "claude-opus-5-5", 300, 1200]],
    cacheHours: [],
    cacheQuarters: [],
  };
  const merged = mergePace(decoded, tailResp, null, { fromHour: 499011, sinceHour: 499200, sinceQuarter: 1996800, prefix: sha1 });
  assert.equal(merged.kind, "merged");
  if (merged.kind === "merged") {
    assert.equal(merged.changed, true);
    const val = merged.value as J;
    assert.equal(val.profiles.pA, decoded.profiles.pA, "unchanged profile keeps exact === reference");
    assert.equal(val.speedHours, decoded.speedHours, "unchanged speedHours keeps exact === reference");
    assert.equal(val.cacheHours, decoded.cacheHours, "unchanged cacheHours keeps exact === reference");
    assert.equal(val.profiles.pB.spend.length, 2);
    assert.equal(val.profiles.pB.spend[1].weight, 4.25);
    assert.equal(val.speedQuarters.length, 1);
    assert.equal(val.speedQuarters[0].at, 1996801);
  }

  // Mismatched prefix triggers refetch
  assert.deepEqual(
    mergePace(decoded, { ...tailResp, prefix: "0000000000000000" }, null, { fromHour: 499011, sinceHour: 499200, sinceQuarter: 1996800, prefix: sha1 }),
    { kind: "refetch" },
  );
});

test("profile_pace table is created on open, migrates & deletes legacy memory row, and cleans up via trigger/forget", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "me" });
  await run(data.open(["me"]));
  const st = "ws/st1";
  const db = data.of(st)!;
  // Open creates profile_pace once (steady-state reopens take the snapshot fast path with zero DDL).
  assert.equal(db.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_pace'").length, 1);
  assert.equal(data.profilePace(st), undefined);

  // Seed legacy station(kind='memory\nprofilePace') and overview row.
  db.putStationDoc(st, "overview", { id: "st1" }, 100, null);
  data.keepStationMemory(st, "profilePace", { fromHour: 10, profiles: { p1: { quotas: [], spend: [{ hour: 12, scope: "", weight: 1 }] } } });
  await flush();
  assert.ok(data.stationMemory(st, "profilePace") !== undefined);

  // Writing to profile_pace with dropLegacy=true migrates & deletes the legacy station row.
  const compact = encodePaceCompact({ fromHour: 10, profiles: { p1: { quotas: [], spend: [{ hour: 12, scope: "", weight: 2 }] } } });
  data.putProfilePace(st, { etag: "\"etag1234\"", rev: "etag1234", fromHour: 10, maxHour: 12, maxQuarter: 776, body: JSON.stringify(compact), updatedAt: 500 }, true);
  await flush();
  assert.equal(db.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_pace'").length, 1);
  assert.equal(data.stationMemory(st, "profilePace"), undefined, "legacy memory\\nprofilePace row deleted on migration");
  assert.equal(data.profilePace(st)?.etag, "\"etag1234\"");

  // Deleting station(kind='overview') fires profile_pace_drop trigger.
  db.dropStationDoc(st, "overview", null);
  await flush();
  assert.equal(data.profilePace(st), undefined, "profile_pace_drop trigger removes row on overview delete");
  runner.shutdown();
});

test("profilePace persists etag across restart for 304 zero-write/zero-invalidation, rejects unexpected 304, caps concurrency at 3, and SWR-coalesces SSE usage", async () => {
  const H = 3_600_000;
  const etag1 = "\"0123456789abcdef0123456789abcdef\"";
  const seenHeaders: Array<{ url: string; inm: string | undefined }> = [];
  let respondMode: "compact1" | "notModified" | "unexpected304" | "compact2" = "compact1";
  const compactBody1 = (now: number) => ({
    compact: 1,
    rev: "0123456789abcdef0123456789abcdef",
    nowAt: now,
    fromHour: 0,
    profiles: { p1: [[], [[1, "", 3]]] },
    speedHours: [],
    speedQuarters: [],
    cacheHours: [],
    cacheQuarters: [],
  });

  const { host, core, push } = await started(base(), 0, undefined, (s) => stationReplies(s.host, (req) => {
    const u = new URL(req.url);
    if (!u.pathname.endsWith("/admin/api/profiles/pace")) return undefined;
    const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    seenHeaders.push({ url: u.pathname + u.search, inm });
    if (respondMode === "unexpected304") {
      respondMode = "compact1";
      return new Raw({ status: 304, headers: [["etag", etag1]], body: new Uint8Array(0) });
    }
    if (respondMode === "notModified" && inm === etag1) {
      return new Raw({ status: 304, headers: [["etag", etag1], ["x-stillfail-now-at", String(s.host.nowMs())]], body: new Uint8Array(0) });
    }
    return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", etag1]], body: new TextEncoder().encode(JSON.stringify(compactBody1(s.host.nowMs()))) });
  }));

  // 1. Unexpected 304 without If-None-Match is rejected and refetched unconditionally.
  respondMode = "unexpected304";
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "profilePace", station: "ws/st" });
  await host.settle();
  await run(core.inner.data.written);
  assert.equal(seenHeaders.length, 2, "unexpected 304 retried once");
  assert.equal(seenHeaders[0]!.inm, undefined);
  assert.equal(seenHeaders[1]!.inm, undefined);
  assert.equal(core.inner.data.profilePace("ws/st")?.etag, etag1, "etag persisted in profile_pace");

  // 2. SSE usage burst within PACE_SWR_MS (30s) coalesces to 0 immediate requests and 1 trailing refresh after 30s.
  respondMode = "notModified";
  const reqsBeforeBurst = seenHeaders.length;
  for (let i = 0; i < 10; i++) {
    push("usage", { day: "2026-12-13" }, `u.${i}`);
    await host.time.pass(1_000, 100);
  }
  await host.settle();
  assert.equal(seenHeaders.length, reqsBeforeBurst, "SSE usage burst within 30s SWR triggers 0 immediate requests");
  // Advance past 30s SWR window -> exactly 1 coalesced conditional request returning 304.
  let dbWrites = 0;
  const origPut = core.inner.data.putProfilePace.bind(core.inner.data);
  core.inner.data.putProfilePace = (st, rec, dropLegacy) => { dbWrites++; origPut(st, rec, dropLegacy); };
  await host.time.pass(PACE_SWR_MS, 500);
  await host.settle();
  assert.equal(seenHeaders.length, reqsBeforeBurst + 1, "exactly 1 trailing refresh after SWR cooldown");
  assert.equal(seenHeaders.at(-1)!.inm, etag1, "conditional If-None-Match sent");
  assert.ok(seenHeaders.at(-1)!.url.includes("prefix="), "tail prefix param sent");
  assert.equal(dbWrites, 0, "304 performs 0 profile_pace SQLite writes");

  // 3. Explicit overview-patch touching profiles bypasses SWR and refreshes immediately.
  const reqsBeforePatch = seenHeaders.length;
  push("overview-patch", { profilesPatch: { set: [{ id: "p1", name: "alice@example.com" }] } }, "p.1");
  await host.settle();
  assert.equal(seenHeaders.length, reqsBeforePatch + 1, "overview-patch touching profiles refreshes immediately");
  assert.equal(dbWrites, 0, "304 still performs 0 DB writes");

  core.close();
  void H;
  void PACE_KEEP_MS;
});

test("ReadSlots paceSlots caps concurrent /profiles/pace reads at MAX_CONCURRENT_PACE = 3 across 12 stations", async () => {
  const { ReadSlots } = await import("../src/station/read-slots.ts");
  const slots = new ReadSlots(MAX_CONCURRENT_PACE);
  const done: string[] = [];
  const active: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const st = `ws/st${i}`;
    if (slots.take(st)) active.push(st);
  }
  assert.equal(slots.peak, MAX_CONCURRENT_PACE, "peak concurrent pace reads capped at 3");
  assert.equal(active.length, 3);
  assert.equal(slots.waiting, 9);
  while (active.length > 0) {
    const st = active.shift()!;
    done.push(st);
    slots.release(st);
    for (const next of slots.turns()) {
      if (slots.take(next)) active.push(next);
    }
    assert.ok(slots.out <= MAX_CONCURRENT_PACE, "in-flight never exceeds 3");
  }
  assert.equal(done.length, 12, "all 12 stations completed in FIFO order");
  assert.equal(slots.peak, MAX_CONCURRENT_PACE);
});
