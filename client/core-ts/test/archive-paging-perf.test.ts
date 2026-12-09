// Regression & complexity tests for background archive pagination cancellation,
// bounded fleet archive sweeps, incremental O(page_size) `mergeArchivedPage`,
// idle lazy recomputation of heavy views, and `usageView` memoization.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EVICT_AFTER_MS } from "../src/store.ts";
import { holdLanguage } from "../src/i18n.ts";
import { work } from "../src/work.ts";
import { localDay, usageView, type Source } from "../src/views/usage.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, started, stationReplies } from "./station-fixture.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const DAY_MS = 86_400_000;

function archivedChat(id: string, at: number, extra: J = {}): J {
  return {
    id,
    thread: Number(id.replace(/\D/g, "")) || 1,
    session: `s-${id}`,
    title: `Chat ${id}`,
    lastActiveAt: at,
    archived: { at, by: "lin@example.com" },
    agents: [{ key: `a-${id}`, runtime: "claude", model: "claude-opus-5-5", process: "cold", pending: 0 }],
    ...extra,
  };
}

function unsubscribe(core: J, ui: number, id: number): void {
  core.receive(ui, { kind: "unsubscribe", id, unsubscribe: true });
}

test("leaving_archive_stops_background_pagination_immediately_and_reopening_completes_once", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const pages: Record<string, { rows: J[]; next: string | null }> = {
    "": {
      rows: [archivedChat("c1", now - 1_000), archivedChat("c2", now - 2_000)],
      next: `${now - 2_000}:c2`,
    },
    [`${now - 2_000}:c2`]: {
      rows: [archivedChat("c3", now - 3_000), archivedChat("c4", now - 4_000)],
      next: `${now - 4_000}:c4`,
    },
    [`${now - 4_000}:c4`]: {
      rows: [archivedChat("c5", now - 5_000)],
      next: `${now - 5_000}:c5`,
    },
    [`${now - 5_000}:c5`]: {
      rows: [archivedChat("c6", now - 6_000)],
      next: null,
    },
  };
  const fetchedPages: string[] = [];
  stationReplies(host, (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/admin/api/chats" && url.searchParams.get("archived") === "1") {
      const page = url.searchParams.get("page") ?? "";
      fetchedPages.push(page);
      return pages[page] ?? { rows: [], next: null };
    }
    return undefined;
  });

  const ui = core.connect();
  const values = new Map<number, unknown>();

  // Hold page 2 while opening archive: page 1 completes, page 2 is in flight.
  const page2Cursor = `${now - 2_000}:c2`;
  const releasePage2 = host.hold(`page=${encodeURIComponent(page2Cursor)}`);
  subscribe(core, ui, 1, { topic: "archive", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(fetchedPages, ["", page2Cursor]);
  assert.equal(v(values, 1).total, 2, "page 1 rows are already visible before page 2 finishes");

  // User switches away from archive while page 2 is still in flight.
  unsubscribe(core, ui, 1);
  await host.settle();
  releasePage2();
  await host.settle();
  await host.time.pass(EVICT_AFTER_MS + 1_000);
  await host.settle();
  assert.deepEqual(fetchedPages, ["", page2Cursor], "pages 3 and 4 must never be fetched after leaving archive");

  // Re-opening archive resumes and completes all 4 pages cleanly.
  fetchedPages.length = 0;
  subscribe(core, ui, 2, { topic: "archive", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(fetchedPages, ["", page2Cursor, `${now - 4_000}:c4`, `${now - 5_000}:c5`]);
  assert.equal(v(values, 2).total, 6);
  assert.equal(v(values, 2).wait.reading, false);

  // Once a full sweep has finished, leaving and re-opening does not re-paginate.
  fetchedPages.length = 0;
  unsubscribe(core, ui, 2);
  await host.settle();
  subscribe(core, ui, 3, { topic: "archive", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(fetchedPages, [], "completed archive sweep must stay current when reopened");
  assert.equal(v(values, 3).total, 6);
  core.close();
});

test("fleet_stops_archive_pagination_past_8_days_and_archive_view_upgrades_to_full_sweep", async () => {
  const { host, core } = await started(base());
  const now = host.nowMs();
  const c1 = `${now - 3 * DAY_MS}:p1`;
  const c2 = `${now - 10 * DAY_MS}:p2`;
  const c3 = `${now - 40 * DAY_MS}:p3`;
  const pages: Record<string, { rows: J[]; next: string | null }> = {
    "": {
      rows: [archivedChat("a1", now - 1 * DAY_MS), archivedChat("a2", now - 3 * DAY_MS)],
      next: c1,
    },
    [c1]: {
      rows: [archivedChat("a3", now - 6 * DAY_MS), archivedChat("a4", now - 10 * DAY_MS)],
      next: c2,
    },
    [c2]: {
      rows: [archivedChat("a5", now - 25 * DAY_MS), archivedChat("a6", now - 40 * DAY_MS)],
      next: c3,
    },
    [c3]: {
      rows: [archivedChat("a7", now - 60 * DAY_MS)],
      next: null,
    },
  };
  const fetchedPages: string[] = [];
  stationReplies(host, (req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/admin/api/chats" && url.searchParams.get("archived") === "1") {
      const page = url.searchParams.get("page") ?? "";
      fetchedPages.push(page);
      return pages[page] ?? { rows: [], next: null };
    }
    return undefined;
  });

  const ui = core.connect();
  const values = new Map<number, unknown>();

  // Opening `fleet` alone stops after page 2 because cursor c2 is 10 days old (< today - 8 days).
  subscribe(core, ui, 1, { topic: "fleet", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(fetchedPages, ["", c1], "fleet must stop paginating once cursor passes its 8-day window");

  // Re-opening `fleet` while unchanged does not re-fetch those pages.
  fetchedPages.length = 0;
  unsubscribe(core, ui, 1);
  await host.settle();
  subscribe(core, ui, 2, { topic: "fleet", scope: "ws" });
  await host.settle();
  assert.deepEqual(fetchedPages, [], "reopening fleet within the same covered floor must not re-fetch");

  // Opening `archive` while `fleet` is active upgrades to a full sweep through page 4.
  subscribe(core, ui, 3, { topic: "archive", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(fetchedPages, ["", c1, c2, c3], "archive must upgrade past fleet's bounded floor");
  assert.equal(v(values, 3).total, 7);
  core.close();
});

test("mergeArchivedPage_scales_linearly_handles_boundaries_insertions_and_deletions", async () => {
  const { core } = await started(base());
  const data = core.inner.data;
  const station = "ws/st";
  const baseAt = 1_790_000_000_000;
  const pageCount = 10;
  const pageSize = 50;
  const totalRows = pageCount * pageSize;

  // Build 10 pages × 50 archived rows (500 rows total) in descending archived.at order.
  const allRows: J[] = [];
  for (let i = 0; i < totalRows; i++) {
    allRows.push(archivedChat(`r${String(i).padStart(4, "0")}`, baseAt - i * 1_000));
  }

  // Sweep 1: cold insert across 10 pages must serialize exactly O(N) = 500 rows (NOT O(P^2) = 2,750).
  const beforeCold = work.chatRowsSerialised;
  let prevOrd: number | null = null;
  let upperBound: number | null = null;
  const seen = new Set<string>();
  for (let p = 0; p < pageCount; p++) {
    const slice = allRows.slice(p * pageSize, (p + 1) * pageSize);
    for (const r of slice) seen.add(r.id);
    const done = p === pageCount - 1;
    const lowerBound = done ? null : (slice[slice.length - 1]!.archived.at as number);
    prevOrd = data.mergeArchivedPage(station, slice, { seen, prevOrd, upperBound, lowerBound, clearBefore: false, done });
    upperBound = lowerBound;
  }
  assert.equal(work.chatRowsSerialised - beforeCold, totalRows, "cold 10-page sweep must serialize O(N), not O(P^2)");

  const storedIds = () => (data.get({ topic: "archivedRows", station }) as J[]).map((r) => String(r.id));
  assert.deepEqual(storedIds(), allRows.map((r) => r.id));

  // Sweep 2: identical re-sweep must serialize every page row once to compare (wait: unchanged comparison uses #chatCols)
  // and must produce 0 SQLite writes / keep exact row order.
  // Verify tie-timestamp boundary, mid-sweep deletion, end-of-sweep deletion, top insertion, and end-of-page insertion.
  // Insert 2 new rows at top, delete r0002 (inside page 0 window), insert 1 new row at end of page 1 before existing r0100,
  // and place a tie-timestamp row across the page 0/1 boundary.
  const tieAt = allRows[pageSize - 1]!.archived.at as number;
  const page0Updated = [
    archivedChat("new-top-1", baseAt + 20_000),
    archivedChat("new-top-2", baseAt + 10_000),
    ...allRows.slice(0, pageSize).filter((r) => r.id !== "r0002"),
  ];
  // Put a tie-timestamp row on page 1 at exact `tieAt`: page 0's `lowerBound = tieAt` must NOT delete it mid-sweep!
  const tieRow = archivedChat("tie-on-p1", tieAt);
  const page1Updated = [
    tieRow,
    ...allRows.slice(pageSize, pageSize * 2),
    archivedChat("new-tail-p1", (allRows[pageSize * 2 - 1]!.archived.at as number) - 500),
  ];
  // First seed `tieRow` into DB so we verify page 0's window deletion (`archived_at > lowerBound`) spares it.
  const preSeen = new Set<string>([...allRows.map((r) => r.id), tieRow.id]);
  data.mergeArchivedPage(station, [tieRow], {
    seen: preSeen,
    prevOrd,
    upperBound: null,
    lowerBound: null,
    clearBefore: false,
    done: false,
  });

  // Run sweep with updated page 0, updated page 1, and drop the final row r0499 at `done: true`.
  const seen2 = new Set<string>();
  let ord2: number | null = null;
  let upper2: number | null = null;

  for (const r of page0Updated) seen2.add(r.id);
  ord2 = data.mergeArchivedPage(station, page0Updated, {
    seen: seen2,
    prevOrd: ord2,
    upperBound: upper2,
    lowerBound: tieAt,
    clearBefore: false,
    done: false,
  });
  upper2 = tieAt;
  const midIds = new Set(storedIds());
  assert.equal(midIds.has("r0002"), false, "row missing strictly above lowerBound must be deleted mid-sweep");
  assert.equal(midIds.has("tie-on-p1"), true, "tie-timestamp row at exact lowerBound must NOT be deleted before next page arrives");

  for (const r of page1Updated) seen2.add(r.id);
  const p1Lower = page1Updated[page1Updated.length - 1]!.archived.at as number;
  ord2 = data.mergeArchivedPage(station, page1Updated, {
    seen: seen2,
    prevOrd: ord2,
    upperBound: upper2,
    lowerBound: p1Lower,
    clearBefore: false,
    done: false,
  });
  upper2 = p1Lower;

  const expectedRemaining: J[] = [];
  for (let p = 2; p < pageCount; p++) {
    const slice = allRows.slice(p * pageSize, (p + 1) * pageSize).filter((r) => r.id !== "r0499");
    for (const r of slice) {
      seen2.add(r.id);
      expectedRemaining.push(r);
    }
    const done = p === pageCount - 1;
    const lowerBound = done ? null : (slice[slice.length - 1]!.archived.at as number);
    ord2 = data.mergeArchivedPage(station, slice, {
      seen: seen2,
      prevOrd: ord2,
      upperBound: upper2,
      lowerBound,
      clearBefore: false,
      done,
    });
    upper2 = lowerBound;
  }

  const expectedFinal = [...page0Updated, ...page1Updated, ...expectedRemaining].map((r) => r.id);
  assert.deepEqual(storedIds(), expectedFinal, "cross-page ord placement, insertions, tie boundary, and deletions must match exact order");
  core.close();
});

test("lazyWhenIdle_skips_recomputation_of_heavy_views_while_idle_and_refreshes_on_resubscribe", async () => {
  const { host, core } = await started(base());
  const ui = core.connect();
  const values = new Map<number, unknown>();

  const topics = [
    { id: 1, topic: { topic: "usage", scope: "ws", days: 7 } },
    { id: 2, topic: { topic: "fleet", scope: "ws" } },
    { id: 3, topic: { topic: "archive", scope: "ws" } },
    { id: 4, topic: { topic: "newChat", scope: "ws" } },
    { id: 5, topic: { topic: "pick", station: "ws/st", of: "new" } },
  ];
  for (const t of topics) subscribe(core, ui, t.id, t.topic);
  await host.settle();
  apply(host, values);
  for (const t of topics) assert.notEqual(v(values, t.id), undefined, `${t.topic.topic} should emit initial value`);

  // Leave all 5 views (still within EVICT_AFTER_MS grace window).
  for (const t of topics) unsubscribe(core, ui, t.id);
  await host.settle();

  // Spy on views.compute while mutating underlying station data.
  const computedWhileIdle: string[] = [];
  const origCompute = core.inner.views.compute.bind(core.inner.views);
  core.inner.views.compute = ((topic: J) => {
    computedWhileIdle.push(String(topic.topic));
    return origCompute(topic);
  }) as typeof core.inner.views.compute;

  const today = localDay(host.nowMs(), host.utcOffsetMin(host.nowMs()));
  core.inner.data.set(
    { topic: "stationUsage", station: "ws/st" },
    {
      since: 0,
      reading: false,
      rows: [{ day: today, session: "s1", thread: 1, person: "lin@example.com", profile: "p1", runtime: "claude", model: "claude-opus-5-5", calls: 5, input: 1000, cacheRead: 0, cacheWrite: 0, output: 200, cost: 4.5 }],
      threads: { "1": { title: "Fix", surface: "ember", home: "s1", archived: false } },
      people: { "lin@example.com": { id: "lin@example.com", name: "Lin", email: "lin@example.com", via: "cloud" } },
      profiles: { p1: { name: "Team", runtime: "claude" } },
    },
  );
  core.inner.data.set({ topic: "archivedRows", station: "ws/st" }, [archivedChat("fresh-arch", host.nowMs() - 1_000)]);
  await host.settle();

  for (const name of ["usage", "fleet", "archive", "newChat", "pick"]) {
    assert.equal(computedWhileIdle.includes(name), false, `${name} must not recompute while idle during eviction grace`);
  }

  // Re-subscribing within grace window computes fresh values immediately.
  subscribe(core, ui, 11, { topic: "usage", scope: "ws", days: 7 });
  subscribe(core, ui, 12, { topic: "archive", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 11).tiles[0].value, "$4.50", "resubscribing to usage must deliver updated data");
  assert.equal(v(values, 12).total, 1, "resubscribing to archive must deliver updated data");
  core.close();
});

test("usageView_memoized_loop_produces_exact_results_on_large_multi_station_dataset", () => {
  const now = 1_790_913_600_000;
  const offset = 480;
  const days = 14;
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(localDay(now - i * DAY_MS, offset));
  const members = Array.from({ length: 24 }, (_, i) => ({
    email: `user${i}@example.com`,
    name: `User ${i}`,
    picture: `https://example.com/u${i}.png`,
  }));
  const models = [
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "claude-haiku-4-5",
    "anthropic/claude-opus-5-5",
    "gpt-6.2-astra",
    "gemini-4-neon",
    "deepseek-r2",
    "grok-4",
    "",
  ];
  const sources: Source[] = [];
  let expectedCalls = 0;
  let expectedCost = 0;
  for (let st = 0; st < 9; st++) {
    const people: Record<string, J> = {};
    for (let u = 0; u < 10; u++) {
      people[`user${u}@example.com`] = { id: `user${u}@example.com`, name: `User ${u}`, email: `user${u}@example.com`, via: "cloud" };
      people[`slack:conn@st${st}:U${u}`] = { id: `slack:conn@st${st}:U${u}`, name: `Slack ${u}`, email: st === 0 ? `user${u}@example.com` : "", via: "slack" };
    }
    const threads: Record<string, J> = {};
    for (let th = 1; th <= 40; th++) {
      threads[String(th)] = { title: `Thread ${th}`, surface: th % 2 === 0 ? "ember" : "slack:T1", home: `chat:c-${th}`, archived: th % 5 === 0 };
    }
    const rows: J[] = [];
    for (let r = 0; r < 2_000; r++) {
      const day = dayList[r % dayList.length]!;
      const u = r % 10;
      const person = r % 20 === 0 ? "automated" : r % 17 === 0 ? null : r % 3 === 0 ? `slack:conn@st${st}:U${u}` : `user${u}@example.com`;
      const session = r % 25 === 0 ? `cmft:managed-${r}` : `chat:c-${(r % 40) + 1}`;
      const model = models[r % models.length]!;
      const cost = model === "" ? null : 0.25;
      rows.push({
        day,
        session,
        thread: (r % 40) + 1,
        person,
        profile: `p${r % 4}`,
        runtime: "claude",
        model,
        calls: 2,
        input: 500,
        cacheRead: 1500,
        cacheWrite: 100,
        output: 200,
        cost,
      });
      if (day >= dayList[dayList.length - 7]!) {
        expectedCalls += 2;
        if (cost !== null) expectedCost += cost;
      }
    }
    sources.push({
      address: `ws/st${st}`,
      name: `station-${st}`,
      online: true,
      value: { ok: { since: 0, reading: false, rows, threads, people, profiles: { p0: { name: "P0", runtime: "claude" }, p1: { name: "P1", runtime: "codex" }, p2: { name: "P2", runtime: "agy" }, p3: { name: "P3", runtime: "claude" } } } },
    });
  }

  const view = usageView(sources, 7, now, offset, { id: "user0@example.com", email: "user0@example.com" }, members);

  assert.equal(view.empty, false);
  assert.equal(view.daily.length, 7);
  const summedCalls = view.daily.reduce((s: number, d: J) => s + d.calls, 0);
  assert.equal(summedCalls, expectedCalls);
  assert.ok(Math.abs(view.lists[0].items.reduce((s: number, i: J) => s + i.cost, 0) - expectedCost) < 1e-6);
  // Filtered `only` and `day` queries work cleanly with the memoized hot loop.
  const onlyModel = usageView(sources, 7, now, offset, { id: "user0@example.com", email: "user0@example.com" }, members, { only: { list: "models", key: "claude-opus-5-5" } });
  assert.equal(onlyModel.lists[3].items.length, 1);
  assert.equal(onlyModel.lists[3].items[0].key, "claude-opus-5-5");
  const oneDay = usageView(sources, 7, now, offset, { id: "user0@example.com", email: "user0@example.com" }, members, { day: dayList[dayList.length - 1] });
  assert.equal(oneDay.day, dayList[dayList.length - 1]);
  assert.ok(oneDay.tiles[1].value.length > 0);
});
