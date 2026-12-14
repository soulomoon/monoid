// A chat list grouped by project across its projects is paged group by group (views.ts `GroupPaging`,
// `projectGroupsPaged`): dynamic priority-first (`GROUP_PREVIEW_ROWS = 0`, showing all pinned / non-stopped / asking
// rows up to the list window `first`, 0 rows by default for all-stopped projects), strict 3-tier intra-group order
// (pinned -> unpinned priority -> unpinned stopped), `chats.window`'s `group`/`groupRows` expanding stopped rows in
// place, collapsed groups taking 0 quota, and `openChat` kept alive in any emitted group (collapsed or uncollapsed).
// 1:1 with `pion/client-core/packages/sync/src/cc_chats_group_paging_test.pion`.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseCall } from "../src/core/calls.ts";
import { CHAT_COUNTS_REMAKE } from "../src/db/chat-counts.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { parseTopic } from "../src/protocol.ts";
import { holdLanguage } from "../src/i18n.ts";
import { GROUP_PREVIEW_ROWS } from "../src/views/views.ts";
import { FakeHost } from "../src/testing.ts";
import { overview, prefs, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const GROUP_EXPAND_STEP = 20;
const ST = "ws/s1";
const NOW = 1_790_000_000_000;

const runningAgent = (id: string) => [{ key: `ag-${id}`, runtime: "claude", process: "running" }];
const askingCard = (id: string) => ({
  decision: { seq: 1, dismissed: false, options: [{ label: "OK" }] },
  agents: [{ key: `ag-${id}`, runtime: "claude", process: "cold", lastTurn: { declared: "block", ending: "need_help" } }],
});

/// 3 active unclassified, alpha with 8 active (2 pinned + 4 running + 2 asking) + 12 stopped (20 total),
/// beta with 2 active + 6 stopped (8 total), gamma with 0 active + 7 stopped (7 total).
function rows(): J[] {
  const out: J[] = [];
  let thread = 1;
  const push = (id: string, project: string | undefined, at: number, extra: J = {}) => {
    const idx = thread++;
    out.push({
      id,
      session: id,
      thread: idx,
      title: id,
      lastActiveAt: at,
      mine: idx % 2 === 1,
      unread: idx % 3 === 1,
      agents: [],
      ...(project !== undefined ? { project } : {}),
      tags: idx % 2 === 1 ? ["bug"] : [],
      ...extra,
    });
  };
  // unclassified: 3 running
  for (let i = 0; i < 3; i++) push(`u${i}`, undefined, NOW - 500_000 - i * 1000, { agents: runningAgent(`u${i}`) });
  // alpha: 2 pinned (older timestamps, still tier 0), 4 running + 2 asking (tier 1), 12 stopped (including newest timestamp a8!)
  push("a0", "alpha", NOW - 50_000, { pinned: NOW - 1000 });
  push("a1", "alpha", NOW - 60_000, { pinned: NOW - 2000 });
  for (let i = 2; i < 6; i++) push(`a${i}`, "alpha", NOW - 10_000 - i * 1000, { agents: runningAgent(`a${i}`) });
  for (let i = 6; i < 8; i++) push(`a${i}`, "alpha", NOW - 10_000 - i * 1000, askingCard(`a${i}`));
  // stopped rows in alpha: a8 has the NEWEST lastActiveAt overall, yet must sort AFTER priority tier 1 when expanded!
  for (let i = 8; i < 20; i++) push(`a${i}`, "alpha", NOW + (i === 8 ? 5000 : -20_000 - i * 1000));
  // beta: 2 running + 6 stopped
  for (let i = 0; i < 2; i++) push(`b${i}`, "beta", NOW - 100_000 - i * 1000, { agents: runningAgent(`b${i}`) });
  for (let i = 2; i < 8; i++) push(`b${i}`, "beta", NOW - 100_000 - i * 1000);
  // gamma: 0 active + 7 stopped
  for (let i = 0; i < 7; i++) push(`g${i}`, "gamma", NOW - 200_000 - i * 1000);
  return out;
}

function rig(customRows?: J[]) {
  const t = setup({ all: true });
  t.set(workspace(), { id: "ws", name: "W", stations: [{ id: "s1", name: "S1", online: true }], members: [] });
  t.set(overview(ST), { viewer: { email: "a@x.com" }, connects: [], slackUsers: [] });
  t.set({ topic: "link", station: ST }, { state: "online" });
  t.set({ topic: "chatRows", station: ST }, customRows ?? rows());
  return t;
}

const GROUPED = { topic: "chats", scope: "ws", mine: false, groupBy: "project" } as const;
const ids = (g: J): string[] => (g.items as J[]).map((r) => r.id);
const shape = (v: J) => (v.groups as J[]).map((g) => [g.key, ids(g)]);
const loaded = (v: J) => (v.groups as J[]).reduce((n, g) => n + (g.items as J[]).length, 0);

async function list(t: ReturnType<typeof rig>, id: number, topic: J, rows_: number, group?: [string, number]) {
  t.views.setChatsWindow(parseTopic(topic)!, rows_, group?.[0], group?.[1]);
  const u = ui();
  t.subscribe(id, topic);
  await t.read(u, id);
  return u;
}

test("dynamic priority-first shows all >5 active rows without truncation and 0 rows for all-stopped projects", async () => {
  const t = rig();
  try {
    assert.equal(GROUP_PREVIEW_ROWS, 0);
    // first=10: u(3) + alpha(7 of 8) -> more = (8-7) + 2 + 0 = 3
    const u = await list(t, 1, GROUPED, 10);
    assert.deepEqual(shape(u.value), [
      ["unclassified", ["u0", "u1", "u2"]],
      ["project:alpha", ["a0", "a1", "a2", "a3", "a4", "a5", "a6"]],
    ]);
    assert.equal(u.value.more, 1 + 2);
    assert.equal((u.value.groups as J[])[1].chatCount, 20);

    // first=30: all 8 active of alpha shown (no 5-row cap), 2 active of beta, 0 rows of all-stopped gamma (header emitted!)
    t.views.setChatsWindow(parseTopic(GROUPED)!, 30);
    await t.read(u, 1);
    assert.deepEqual(shape(u.value), [
      ["unclassified", ["u0", "u1", "u2"]],
      ["project:alpha", ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"]],
      ["project:beta", ["b0", "b1"]],
      ["project:gamma", []],
    ]);
    assert.equal(u.value.more ?? 0, 0);
    assert.equal((u.value.groups as J[])[3].chatCount, 7);
  } finally {
    t.store.runner.shutdown();
  }
});

test("expanding active and 0-active groups keeps strict 3-tier order (pinned -> priority -> stopped) in place", async () => {
  const t = rig();
  try {
    const u = await list(t, 1, GROUPED, 30);
    const before = shape(u.value);
    // Expand alpha (+20): a0..a1 (pinned), a2..a7 (unpinned priority), a8..a19 (stopped, even though a8 is newest!)
    t.views.setChatsWindow(parseTopic(GROUPED)!, loaded(u.value) + GROUP_EXPAND_STEP, "project:alpha", 8 + GROUP_EXPAND_STEP);
    await t.read(u, 1);
    const afterAlpha = shape(u.value);
    assert.deepEqual(afterAlpha[0], before[0]);
    assert.deepEqual(afterAlpha[1], [
      "project:alpha",
      ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10", "a11", "a12", "a13", "a14", "a15", "a16", "a17", "a18", "a19"],
    ]);
    assert.deepEqual(afterAlpha.slice(2), before.slice(2));

    // Expand 0-active gamma (+20 from 0 loaded): all 7 stopped rows expand in place
    t.views.setChatsWindow(parseTopic(GROUPED)!, loaded(u.value) + GROUP_EXPAND_STEP, "project:gamma", GROUP_EXPAND_STEP);
    await t.read(u, 1);
    const afterGamma = shape(u.value);
    assert.deepEqual(afterGamma[3], ["project:gamma", ["g0", "g1", "g2", "g3", "g4", "g5", "g6"]]);
  } finally {
    t.store.runner.shutdown();
  }
});

test("collapsed group takes 0 quota and openChat stays kept alive in both collapsed and uncollapsed groups", async () => {
  const t = rig();
  try {
    // Collapse alpha: u(3) + beta(2) + gamma(0) all fit inside first=10
    t.set(prefs(), { groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) } });
    const u = await list(t, 1, GROUPED, 10);
    assert.deepEqual(shape(u.value), [
      ["unclassified", ["u0", "u1", "u2"]],
      ["project:alpha", []],
      ["project:beta", ["b0", "b1"]],
      ["project:gamma", []],
    ]);
    assert.equal(u.value.more ?? 0, 0);

    // Open stopped a9 in collapsed alpha: kept alive without deducting quota
    t.set(prefs(), {
      groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) },
      openChat: { ws: { station: ST, key: "a9" } },
    });
    await t.read(u, 1);
    assert.deepEqual(shape(u.value)[1], ["project:alpha", ["a9"]]);

    // Open pinned a0 in collapsed alpha: preserves pinned: true and "已固定" dayBreak
    t.set(prefs(), {
      groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) },
      openChat: { ws: { station: ST, key: "a0" } },
    });
    await t.read(u, 1);
    const alphaPin = (u.value.groups as J[]).find((g) => g.key === "project:alpha");
    assert.equal(alphaPin.items[0].id, "a0");
    assert.equal(alphaPin.items[0].pinned, true);
    assert.equal(alphaPin.dayBreaks?.[0]?.label, "已固定");

    // Uncollapse all, open running b0 in beta, then transition BOTH b0 and b1 to stopped (all_done):
    // b1 (not openChat) exits default view; b0 (openChat) stays kept alive in uncollapsed beta!
    t.set(prefs(), { openChat: { ws: { station: ST, key: "b0" } } });
    t.views.setChatsWindow(parseTopic(GROUPED)!, 30);
    await t.read(u, 1);
    const nextRows = rows().map((r) => (r.id === "b0" || r.id === "b1" ? { ...r, agents: [] } : r));
    t.set({ topic: "chatRows", station: ST }, nextRows);
    await t.read(u, 1);
    assert.deepEqual((u.value.groups as J[]).find((g) => g.key === "project:beta").items.map((r: J) => r.id), ["b0"]);

    // Clearing openChat (e.g. newChat) drops b0 from beta immediately (beta becomes 0-active, items: [])
    t.set(prefs(), {});
    await t.read(u, 1);
    assert.deepEqual((u.value.groups as J[]).find((g) => g.key === "project:beta").items.map((r: J) => r.id), []);
  } finally {
    t.store.runner.shutdown();
  }
});

test("openChat keepalive enforces led=0, mine, and unread filters", async () => {
  const custom = [
    ...rows(),
    { id: "a-led", session: "a-led", thread: 901, title: "led", lastActiveAt: NOW + 10_000, mine: true, unread: true, project: "alpha", opener: { led: true, session: "a0" }, agents: [] },
    { id: "a-notmine", session: "a-notmine", thread: 902, title: "nm", lastActiveAt: NOW + 9_000, mine: false, unread: true, project: "alpha", agents: [] },
    { id: "a-read", session: "a-read", thread: 903, title: "rd", lastActiveAt: NOW + 8_000, mine: true, unread: false, project: "alpha", agents: [] },
  ];
  const t = rig(custom);
  try {
    t.set(prefs(), {
      groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) },
      openChat: { ws: { station: ST, key: "a-led" } },
    });
    const uAll = await list(t, 1, GROUPED, 30);
    assert.deepEqual((uAll.value.groups as J[]).find((g) => g.key === "project:alpha").items, [], "led=1 never leaks");

    t.set(prefs(), {
      groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) },
      openChat: { ws: { station: ST, key: "a-notmine" } },
    });
    const uMine = await list(t, 2, { ...GROUPED, mine: true }, 30);
    assert.deepEqual((uMine.value.groups as J[]).find((g) => g.key === "project:alpha").items, [], "non-mine never leaks under mine=true");

    t.set(prefs(), {
      groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:alpha"] }) },
      openChat: { ws: { station: ST, key: "a-read" } },
    });
    const uUnread = await list(t, 3, { ...GROUPED, unread: true }, 30);
    assert.deepEqual((uUnread.value.groups as J[]).find((g) => g.key === "project:alpha").items, [], "read chat never leaks under unread=true");
  } finally {
    t.store.runner.shutdown();
  }
});

test("exact window exhaustion (rem == 0) still emits trailing collapsed and 0-active group headers", async () => {
  const mk = (withZeta: boolean) => {
    const out: J[] = [];
    let th = 1;
    const add = (p: string, n: number, proj: string | undefined, active: boolean) => {
      for (let i = 0; i < n; i++) {
        const id = `${p}${i}`;
        out.push({
          id, session: id, thread: th++, title: id, lastActiveAt: NOW - th * 1000, mine: true, unread: false,
          ...(proj !== undefined ? { project: proj } : {}),
          agents: active ? runningAgent(id) : [],
        });
      }
    };
    add("u", 3, undefined, true);
    add("a", 5, "alpha", true);
    add("b", 5, "beta", true);
    add("d", 6, "delta", false); // 0-active uncollapsed
    add("g", 6, "gamma", true); // collapsed
    if (withZeta) add("z", 4, "zeta", true);
    return out;
  };
  // Case 1: u(3)+alpha(5)+beta(5) = 13 == first, followed by 0-active delta and collapsed gamma -> both headers emitted, more == 0
  const t1 = rig(mk(false));
  try {
    t1.set(prefs(), { groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:gamma"] }) } });
    const u1 = await list(t1, 1, GROUPED, 13);
    assert.deepEqual(
      (u1.value.groups as J[]).map((g) => [g.key, ids(g).length]),
      [["unclassified", 3], ["project:alpha", 5], ["project:beta", 5], ["project:delta", 0], ["project:gamma", 0]],
    );
    assert.equal(u1.value.more ?? 0, 0);
  } finally {
    t1.store.runner.shutdown();
  }
  // Case 2: trailing active zeta(4) after delta & gamma -> delta & gamma emitted, zeta not emitted, more == 4
  const t2 = rig(mk(true));
  try {
    t2.set(prefs(), { groupCollapsed: { ws: JSON.stringify({ d: false, x: ["project:gamma"] }) } });
    const u2 = await list(t2, 1, GROUPED, 13);
    assert.deepEqual(
      (u2.value.groups as J[]).map((g) => [g.key, ids(g).length]),
      [["unclassified", 3], ["project:alpha", 5], ["project:beta", 5], ["project:delta", 0], ["project:gamma", 0]],
    );
    assert.equal(u2.value.more, 4);
  } finally {
    t2.store.runner.shutdown();
  }
});

test("unread and tag filters apply dynamic priority-first paging", async () => {
  const t = rig();
  try {
    const uUnread = await list(t, 1, { ...GROUPED, unread: true }, 30);
    const alphaUnread = (uUnread.value.groups as J[]).find((g) => g.key === "project:alpha");
    assert.ok(alphaUnread.items.every((r: J) => r.unread === true));
    assert.ok(alphaUnread.items.length > 0 && alphaUnread.items.length <= 8);

    const uTag = await list(t, 2, { ...GROUPED, tag: "bug" }, 30);
    const alphaTag = (uTag.value.groups as J[]).find((g) => g.key === "project:alpha");
    assert.ok(alphaTag.items.every((r: J) => (r.tags as string[]).includes("bug")));
    assert.ok(alphaTag.items.length > 0 && alphaTag.items.length <= 8);
  } finally {
    t.store.runner.shutdown();
  }
});

test("chats.window validates group and groupRows", () => {
  assert.throws(() => parseCall("chats.window", { scope: "ws", groupBy: "project", rows: 30, group: "", groupRows: 20 }));
  assert.throws(() => parseCall("chats.window", { scope: "ws", groupBy: "project", rows: 30, group: "project:a", groupRows: -1 }));
  assert.throws(() => parseCall("chats.window", { scope: "ws", groupBy: "project", rows: 30, group: "project:a", groupRows: 1.5 }));
  assert.ok(parseCall("chats.window", { scope: "ws", groupBy: "project", rows: 30, group: "project:a", groupRows: 20 }));
});

test("fallback groupSummary without chat_counts counts pinned-stopped rows in activeCount", async () => {
  const custom: J[] = [
    { id: "p-pin", session: "p-pin", thread: 1, title: "p-pin", lastActiveAt: NOW - 50_000, pinned: NOW - 1000, mine: true, unread: false, project: "alpha", agents: [] },
    { id: "p-r1", session: "p-r1", thread: 2, title: "p-r1", lastActiveAt: NOW - 10_000, mine: true, unread: false, project: "alpha", agents: runningAgent("p-r1") },
    { id: "p-r2", session: "p-r2", thread: 3, title: "p-r2", lastActiveAt: NOW - 20_000, mine: true, unread: false, project: "alpha", agents: runningAgent("p-r2") },
    { id: "p-stop", session: "p-stop", thread: 4, title: "p-stop", lastActiveAt: NOW + 5000, mine: true, unread: false, project: "alpha", agents: [] },
  ];
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  const host1 = new FakeHost();
  host1.openDbHook = () => sql;
  const t1 = setup({ all: true, host: host1 });
  t1.set(workspace(), { id: "ws", name: "W", stations: [{ id: "s1", name: "S1", online: true }], members: [] });
  t1.set(overview(ST), { viewer: { email: "a@x.com" }, connects: [], slackUsers: [] });
  t1.set({ topic: "link", station: ST }, { state: "online" });
  t1.set({ topic: "chatRows", station: ST }, custom);
  t1.store.runner.shutdown();
  // Simulate upgrade window where chat_counts rebuild is deferred (`chatCountsReady = false`)
  sql.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, '1')", [CHAT_COUNTS_REMAKE]);
  const queries: string[] = [];
  const origAll = sql.all.bind(sql);
  sql.all = (q, params) => {
    queries.push(q);
    return origAll(q, params);
  };
  const host2 = new FakeHost();
  host2.openDbHook = () => sql;
  const t2 = setup({ all: true, host: host2 });
  t2.set(workspace(), { id: "ws", name: "W", stations: [{ id: "s1", name: "S1", online: true }], members: [] });
  t2.set(overview(ST), { viewer: { email: "a@x.com" }, connects: [], slackUsers: [] });
  t2.set({ topic: "link", station: ST }, { state: "online" });
  try {
    const u = await list(t2, 1, GROUPED, 30);
    const alpha = (u.value.groups as J[]).find((g) => g.key === "project:alpha");
    assert.ok(queries.some((q) => /FROM chat AS c INDEXED BY chat_group/.test(q)), "must run fallback groupSummary SQL");
    assert.ok(!queries.some((q) => /FROM chat_counts/.test(q)), "must not query chat_counts when chatCountsReady=false");
    assert.deepEqual(ids(alpha), ["p-pin", "p-r1", "p-r2"], "all 3 priority rows (1 pinned-stopped + 2 running) shown on fallback SQL");
    assert.equal(alpha.chatCount, 4);
  } finally {
    t2.store.runner.shutdown();
  }
});

test("tone=wait without decision card is treated as priority (Tier 1) above newer stopped rows", async () => {
  const custom: J[] = [
    { id: "w-wait", session: "w-wait", thread: 1, title: "w-wait", lastActiveAt: NOW - 30_000, mine: true, unread: false, project: "alpha", agents: [{ key: "ag-w", runtime: "claude", process: "cold", lastTurn: { declared: "block", ending: "need_help" } }] },
    { id: "w-stop", session: "w-stop", thread: 2, title: "w-stop", lastActiveAt: NOW + 5000, mine: true, unread: false, project: "alpha", agents: [] },
  ];
  const t = rig(custom);
  try {
    const u = await list(t, 1, GROUPED, 30);
    assert.deepEqual(ids((u.value.groups as J[])[0]), ["w-wait"], "tone=wait shown by default, stopped hidden");
    t.views.setChatsWindow(parseTopic(GROUPED)!, 30, "project:alpha", 20);
    await t.read(u, 1);
    assert.deepEqual(ids((u.value.groups as J[])[0]), ["w-wait", "w-stop"], "tone=wait stays above newer stopped row on expand");
  } finally {
    t.store.runner.shutdown();
  }
});
