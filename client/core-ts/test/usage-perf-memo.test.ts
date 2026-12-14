import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { localDay, usageAccountMetaSig, usageAllowances, usageView, usageViewCore, type Source } from "../src/views/usage.ts";
import { usageSummary } from "../src/views/usage-summary.ts";
import { fixture, OPENS } from "./real-size.ts";
import { link, setup, ui } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const NOW = 1_790_913_600_000; // 2026-10-02T12:00:00+08:00
const DAY_MS = 86_400_000;

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object") {
    for (const val of Object.values(v as Record<string, unknown>)) deepFreeze(val);
    Object.freeze(v);
  }
  return v;
}

function makeRichStation(stIdx: number, now: number, offset: number): J {
  const rows: J[] = [];
  const threads: Record<string, J> = {};
  const people: Record<string, J> = {
    "lin@example.com": { id: "lin@example.com", name: "Lin", email: "lin@example.com", via: "cloud" },
    "kai@example.com": { id: "kai@example.com", name: "Kai", email: "kai@example.com", via: "cloud" },
    "slack:c1@other:U1": { id: "slack:c1@other:U1", name: "Lin Slack", email: "lin@example.com", via: "slack" },
  };
  const profiles: Record<string, J> = {
    sub0: { name: "Sub Pro", runtime: "claude", access: { kind: "subscription" } },
    api0: { name: "API Key", runtime: "claude", access: { kind: "anthropic-api" } },
  };
  const owners: Record<string, string> = {};
  const models = ["claude-opus-5-5", "claude-sonnet-4-5", "gpt-6.2-astra", "gemini-4-neon"];
  // 40 titled threads per station (> USAGE_LIST_LIMIT=16) so truncation + `others` float parity are exercised
  for (let th = 1; th <= 40; th++) {
    threads[String(th)] = {
      title: `Task ${stIdx}-${th}`,
      surface: th % 5 === 0 ? "slack:T1" : "ember",
      home: `chat:c-${stIdx}-${th}`,
      archived: th % 7 === 0,
    };
    owners[`chat:c-${stIdx}-${th}`] = th % 2 === 0 ? "lin@example.com" : "kai@example.com";
  }
  for (let d = 0; d < 60; d++) {
    const day = localDay(now - d * DAY_MS, offset);
    for (let r = 0; r < 10; r++) {
      const th = ((d * 7 + r + stIdx) % 45) + 1; // 41..45 are deleted chats
      const session = th === 45 ? `channel:cmft-${stIdx}` : `chat:c-${stIdx}-${th}`;
      const person = r === 9 ? "system:auto" : r % 3 === 0 ? "lin@example.com" : r % 3 === 1 ? "kai@example.com" : "slack:c1@other:U1";
      const profile = r % 4 === 0 ? "api0" : "sub0";
      const model = models[(d + r + stIdx) % models.length]!;
      const calls = 1 + ((d + r) % 4);
      const cost = r === 8 && d % 5 === 0 ? null : Number((((stIdx + 1) * 0.13 + (r + 1) * 0.07 + (d % 7) * 0.03) * calls).toFixed(4));
      rows.push({
        day,
        session,
        thread: th,
        person,
        profile,
        runtime: "claude",
        model,
        calls,
        input: 100 * calls,
        cacheRead: 800 * calls,
        cacheWrite: 50 * calls,
        output: 40 * calls,
        cost,
      });
    }
  }
  return {
    since: now - 59 * DAY_MS,
    from: now - 59 * DAY_MS,
    detailSince: stIdx === 2 ? now - 4 * DAY_MS : undefined,
    reading: false,
    rows,
    threads,
    people,
    profiles,
    owners,
    prices: {
      note: "Prices per 1M tokens",
      rows: [
        { model: "claude-opus-5-5", input: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
        { model: "gpt-6.2-astra", input: 2.5, cacheRead: 0.25, output: 10 },
      ],
    },
    history: {
      days: Array.from({ length: 30 }, (_, i) => ({
        day: localDay(now - i * DAY_MS, offset),
        tokens: 10_000 * (i + 1),
        cost: i % 6 === 0 ? null : Number(((i + 1) * 1.25).toFixed(2)),
        calls: 5 + i,
      })),
      places: { ember: 10, slack: 4 },
      archived: 3,
      remoteRuns: 2,
      cards: 1,
      picked: 1,
    },
  };
}

test("frozen StationUsageIndex matches unindexed usageView bit-for-bit across all picks and flags", () => {
  const offset = 480;
  const rawDocs = [0, 1, 2, 3].map((i) => makeRichStation(i, NOW, offset));
  const frozenDocs = rawDocs.map((d) => deepFreeze(structuredClone(d)));
  const accounts: J[] = [
    {
      key: "sub:claude:lin@example.com",
      title: "Lin Max",
      group: "claude",
      profile: { planText: "Max 20x", access: { kind: "subscription" }, quota: { state: "ok", windows: [{ label: "5h", usedPercent: 25 }] } },
      members: [0, 1, 2, 3].map((i) => ({ station: `ws/st-${i}`, profileId: "sub0" })),
    },
    {
      key: "api:anthropic:prod",
      title: "API Prod",
      group: "key",
      profile: { access: { kind: "anthropic-api" } },
      members: [0, 1, 2, 3].map((i) => ({ station: `ws/st-${i}`, profileId: "api0" })),
    },
  ];
  const members = [{ email: "lin@example.com", name: "Lin Member", picture: "https://p/lin" }];
  const me = { id: "kai@example.com", email: "kai@example.com" };
  const makeSources = (docs: J[]): Source[] =>
    docs.map((doc, i) => ({ address: `ws/st-${i}`, name: `Station ${i}`, online: i !== 3, value: { ok: doc } }));
  const mutableSources = makeSources(rawDocs);
  const frozenSources = makeSources(frozenDocs);
  const pickDay = localDay(NOW - 2 * DAY_MS, offset);

  const cases: Array<[number, J]> = [
    [1, {}],
    [7, {}],
    [7, { split: "people" }],
    [7, { split: "chats" }],
    [7, { split: "profiles" }],
    [7, { split: "models" }],
    [7, { all: true }],
    [7, { prices: true }],
    [7, { autoToOwner: true }],
    [7, { day: pickDay }],
    [7, { only: { list: "people", key: "lin@example.com" } }],
    [7, { only: { list: "profiles", key: "sub:claude:lin@example.com" } }],
    [7, { only: { list: "models", key: "claude-opus-5-5" } }],
    [30, { split: "chats", all: false, autoToOwner: true }],
    [30, { all: true, prices: true }],
  ];
  for (const [days, pick] of cases) {
    const expected = usageView(mutableSources, days, NOW, offset, me, members, pick, accounts);
    const actual = usageView(frozenSources, days, NOW, offset, me, members, pick, accounts);
    assert.deepEqual(actual, expected, `parity mismatch for days=${days} pick=${JSON.stringify(pick)}`);
    // Verify core + allowances split equals usageView
    const core = usageViewCore(frozenSources, days, NOW, offset, me, members, pick, accounts);
    assert.deepEqual({ ...core.view, accounts: usageAllowances(accounts, core.spentBy) }, expected);
    if (!pick.all && expected.lists[1].items.length === 16) {
      assert.ok(expected.lists[1].total > 16, "expected truncated chats list to carry total");
    }
  }
  // Usage summary parity between frozen and mutable docs
  assert.deepEqual(usageSummary(frozenSources, NOW, offset, "Workspace"), usageSummary(mutableSources, NOW, offset, "Workspace"));

  // Mutable (non-frozen) doc must never be cached across in-place mutations
  const mutDoc = structuredClone(rawDocs[0]!);
  const mutSrc: Source[] = [{ address: "ws/st-0", name: "Station 0", online: true, value: { ok: mutDoc } }];
  const before = usageView(mutSrc, 7, NOW, offset, me, members, {}, accounts);
  mutDoc.rows.push({
    day: localDay(NOW, offset),
    session: "chat:c-mut",
    thread: 1,
    person: "lin@example.com",
    profile: "sub0",
    runtime: "claude",
    model: "claude-opus-5-5",
    calls: 1,
    input: 100,
    cacheRead: 0,
    cacheWrite: 0,
    output: 10,
    cost: 500,
  });
  const after = usageView(mutSrc, 7, NOW, offset, me, members, {}, accounts);
  assert.notEqual(after.tiles[0].value, before.tiles[0].value, "mutable doc mutation must be observed immediately");
});

test("usageAccountMetaSig ignores quota-only changes and detects metadata/access changes", () => {
  const baseAcc: J = {
    key: "sub:claude:lin@example.com",
    title: "Lin",
    group: "claude",
    profile: { planText: "Max 20x", access: { kind: "subscription" }, quota: { state: "ok", windows: [{ label: "5h", usedPercent: 10 }] } },
    members: [{ station: "ws/s1", profileId: "p1" }],
  };
  const quotaChanged = structuredClone(baseAcc);
  quotaChanged.profile.quota.windows[0].usedPercent = 85;
  assert.equal(usageAccountMetaSig([quotaChanged]), usageAccountMetaSig([baseAcc]));

  const titleChanged = structuredClone(baseAcc);
  titleChanged.title = "Lin Renamed";
  assert.notEqual(usageAccountMetaSig([titleChanged]), usageAccountMetaSig([baseAcc]));

  const accessEmptyObj = structuredClone(baseAcc);
  accessEmptyObj.profile.access = {};
  const accessNull = structuredClone(baseAcc);
  accessNull.profile.access = null;
  assert.notEqual(usageAccountMetaSig([accessEmptyObj]), usageAccountMetaSig([accessNull]));
});

test("Views usage memo reuses core and summary on quota-only overview updates and invalidates on metadata/usage/midnight", async () => {
  const t = setup({ all: true });
  const now = t.host.nowMs();
  const offset = t.host.utcOffsetMin(now);
  const st0 = "ws/s0";
  const st1 = "ws/s1";
  const templateOv = fixture(now, OPENS).find(([tp]) => tp.topic === "overview")![1] as J;
  const baseProfile = structuredClone(templateOv.profiles.find((p: J) => p.runtime === "claude" && p.quota?.state === "ok")!);
  const ovWithQuota = (usedPct: number, plan = "max_20x") => {
    const ov = structuredClone(templateOv);
    const p = structuredClone(baseProfile);
    p.id = "sub0";
    p.name = "Lin Sub";
    p.email = "lin@example.com";
    p.share = undefined;
    if (p.check) p.check.plan = plan;
    p.quota.plan = plan;
    p.quota.windows = [{ label: "5 小时", usedPercent: usedPct, resetsAt: now + 3_600_000 }];
    ov.profiles = [p];
    return ov;
  };
  const emptyOv = () => {
    const ov = structuredClone(templateOv);
    ov.profiles = [];
    return ov;
  };
  t.set({ topic: "me" }, { id: "lin@example.com", email: "lin@example.com", name: "Lin" });
  t.set({ topic: "workspace", workspace: "ws" }, {
    id: "ws",
    name: "Test WS",
    stations: [
      { id: "s0", name: "Alpha", online: true },
      { id: "s1", name: "Beta", online: true },
    ],
    members: [{ email: "lin@example.com", name: "Lin" }],
  });
  t.set(link(st0), { state: "online" });
  t.set(link(st1), { state: "online" });
  t.set({ topic: "overview", station: st0 }, ovWithQuota(15));
  t.set({ topic: "overview", station: st1 }, emptyOv());
  const doc0 = makeRichStation(0, now, offset);
  const doc1 = makeRichStation(1, now, offset);
  t.set({ topic: "stationUsage", station: st0 }, doc0);
  t.set({ topic: "stationUsage", station: st1 }, doc1);

  const topic = { topic: "usage" as const, scope: "ws", days: 7 };
  const u = ui();
  t.subscribe(1, topic);
  await t.read(u, 1);
  const v0 = structuredClone(u.value as J);
  const raw0 = structuredClone((t.store.value(topic) as J)?.ok);
  assert.ok(v0 && !v0.empty && v0.summary, "initial usage value must populate summary and totals");
  assert.ok(Array.isArray(raw0?.accounts) && raw0.accounts.length > 0, "unshaped core usage must include accounts allowances");

  // 1) Quota-only overview update: allowances refresh on core value, core tiles/daily/lists and summary stay identical
  t.set({ topic: "overview", station: st0 }, ovWithQuota(72));
  await t.read(u, 1);
  const v1 = structuredClone(u.value as J);
  const raw1 = structuredClone((t.store.value(topic) as J)?.ok);
  assert.deepEqual(v1.tiles, v0.tiles);
  assert.deepEqual(v1.summary, v0.summary);
  assert.deepEqual(v1.lists, v0.lists);
  assert.notDeepEqual(raw1.accounts, raw0.accounts, "quota-only overview update must refresh core allowances");

  // 2) Account metadata plan change: profile list item updates immediately
  t.set({ topic: "overview", station: st0 }, ovWithQuota(72, "max_5x"));
  await t.read(u, 1);
  const v2 = structuredClone(u.value as J);
  assert.ok(JSON.stringify(v2.lists[2]).includes("Max 5x"), "account metadata plan change must invalidate usage view cache");

  // 3) Station usage update: totals update immediately
  const doc0More = structuredClone(doc0);
  doc0More.rows.push({
    day: localDay(now, offset),
    session: "chat:c-bump",
    thread: 1,
    person: "lin@example.com",
    profile: "sub0",
    runtime: "claude",
    model: "claude-opus-5-5",
    calls: 2,
    input: 1000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 200,
    cost: 420.5,
  });
  t.set({ topic: "stationUsage", station: st0 }, doc0More);
  await t.read(u, 1);
  const v3 = structuredClone(u.value as J);
  assert.notEqual(v3.tiles[0].value, v1.tiles[0].value, "new usage row must invalidate usage view cache");

  // 4) Midnight rollover: advancing wall clock 24h + triggering an overview/quota update must NOT hit yesterday's cache
  t.host.nowMs = () => now + DAY_MS + 1000;
  t.set({ topic: "overview", station: st0 }, ovWithQuota(73));
  await t.read(u, 1);
  const v4 = structuredClone(u.value as J);
  assert.notEqual(v4.daily[6].day, v3.daily[6].day, "midnight rollover must advance daily window");
});
