// Tests for Data.chatWindow, Data.chatGroupLatest, and #chatAnswers LRU caching:
// - Below-cutoff cold lastActiveAt ticks, led=1 subchats, mine=false rows on mine=true lists, and other-project updates
//   must run 0 window/groupLatest/counts/groupSummary SQL and wake 0 list row rebuilds.
// - Monotonic in-window lastActiveAt bumps maintain window ordering and groupLatest maxes in RAM (0 window/groupLatest SQL).
// - #chatAnswers uses true LRU so unrelated queries do not evict active quiet stations' counts/groupSummary caches.
// - Edge cases (lastActiveAt decrease, exact tie with window tail, pin/unpin, archive/delete, project move,
//   unclassified null vs "", unread/tag/watching/hidden filters, station reset) and 100-step randomized differential fuzz
//   stay byte-for-byte identical to uncached SQLite.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAT_READS } from "../src/db/chat-reads.ts";
import { SqlError } from "../src/host.ts";
import { holdLanguage } from "../src/i18n.ts";
import { work } from "../src/work.ts";
import { link, rows, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const agent = (key: string, running = false, watching = false): J => ({
  key,
  connect: "c1",
  profile: "p1",
  runtime: "claude",
  model: "opus",
  effort: null,
  process: running ? "running" : "cold",
  pending: 0,
  lastTurn: null,
  ...(watching ? { watch: { active: true } } : {}),
});

function makeRow(
  station: string,
  id: string,
  at: number,
  opts: {
    mine?: boolean;
    led?: boolean;
    hidden?: boolean;
    unread?: boolean;
    pinned?: number | null;
    project?: string | null;
    tags?: string[];
    running?: boolean;
    watching?: boolean;
    title?: string;
    thread?: number;
  } = {},
): J {
  return {
    id,
    session: id,
    thread: opts.thread ?? 1,
    title: opts.title ?? `${id} title`,
    agents: [agent(id, opts.running ?? false, opts.watching ?? false)],
    last: null,
    unread: opts.unread ?? false,
    mine: opts.mine ?? true,
    hidden: opts.hidden ?? false,
    lastActiveAt: Math.trunc(at),
    pinned: opts.pinned ?? null,
    ...(opts.project !== undefined ? { project: opts.project } : {}),
    ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
    ...(opts.led ? { opener: { session: "parent", led: true } } : {}),
    connect: null,
    origin: null,
  };
}

const workspaceOf = (ids: string[], nowS: number): J => ({
  id: "ws",
  stations: ids.map((id) => ({ id, name: id, last_seen: Math.trunc(nowS), version: "0.4.0" })),
});

const value = (t: ReturnType<typeof setup>, topic: J): J => {
  const v = t.store.value(topic);
  return v !== undefined && "ok" in v ? v.ok : undefined;
};

function countStatements(t: ReturnType<typeof setup>, stations: string[]): Map<string, number> {
  const runs = new Map<string, number>();
  for (const st of stations) {
    const db = t.data.of(st) as J;
    if (!db || db.__counted) continue;
    db.__counted = true;
    const was = db.chatCounted.bind(db);
    db.chatCounted = (read: J, p: J, params?: J) => {
      const key = read.name as string;
      runs.set(key, (runs.get(key) ?? 0) + 1);
      return was(read, p, params);
    };
  }
  return runs;
}

test("below-cutoff cold updates, led=1, mine=false, and other-project ticks run 0 SQL and 0 row wakeups", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  for (const id of ["a", "b"]) {
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
  }
  // 20 chats per station (40 total), window limit = 10, grouped by project, mine = true.
  const aRows: J[] = [];
  const bRows: J[] = [];
  for (let i = 0; i < 20; i++) {
    const proj = i % 3 === 0 ? "alpha" : i % 3 === 1 ? "beta" : null;
    aRows.push(makeRow("ws/a", `a-${i}`, now - i * 2000, { mine: true, project: proj, thread: i + 1, running: true }));
    bRows.push(makeRow("ws/b", `b-${i}`, now - (i * 2000 + 1000), { mine: true, project: proj, thread: i + 1, running: true }));
  }
  aRows.push(makeRow("ws/a", "a-led", now + 1000, { mine: true, led: true, project: "alpha", thread: 99 }));
  bRows.push(makeRow("ws/b", "b-other", now + 2000, { mine: false, project: "beta", thread: 98 }));
  t.set(rows("ws/a"), aRows);
  t.set(rows("ws/b"), bRows);

  const LIST = { topic: "chats", scope: "ws", mine: true, groupBy: "project" };
  t.window(LIST, 15);
  t.subscribe(1, LIST);
  await t.read(u, 1);

  const before = value(t, LIST);
  assert.ok(before.groups.length >= 2);

  const runs = countStatements(t, ["ws/a", "ws/b"]);
  const listedBefore = work.listed;

  // 1) Update led=1 subchat
  t.data.putChat("ws/a", makeRow("ws/a", "a-led", now + 5000, { mine: true, led: true, project: "alpha", thread: 99, title: "led tick" }));
  // 2) Update mine=false chat
  t.data.putChat("ws/b", makeRow("ws/b", "b-other", now + 6000, { mine: false, project: "beta", thread: 98, title: "other tick" }));
  // 3) Update below-cutoff cold chat (a-19 at now-38000 -> now-35000, tail is around now-9000, alpha max is now)
  t.data.putChat("ws/a", makeRow("ws/a", "a-19", now - 35000, { mine: true, project: "beta", thread: 20, title: "cold tick", running: true }));
  await t.read(u, 1);

  assert.equal(work.listed - listedBefore, 0, "no row projection wakeup on ignored/cold ticks");
  assert.deepEqual([...runs], [], "zero SQL statements on ignored/cold ticks");
  assert.deepEqual(value(t, LIST), before);
});

test("in-window monotonic lastActiveAt bump maintains window and groupLatest in RAM with 0 SQL", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  for (const id of ["a", "b"]) {
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
  }
  const aRows: J[] = [];
  const bRows: J[] = [];
  for (let i = 0; i < 15; i++) {
    const proj = i % 2 === 0 ? "alpha" : "beta";
    aRows.push(makeRow("ws/a", `a-${i}`, now - i * 2000, { mine: true, project: proj, thread: i + 1, running: true }));
    bRows.push(makeRow("ws/b", `b-${i}`, now - (i * 2000 + 1000), { mine: true, project: proj, thread: i + 1, running: true }));
  }
  t.set(rows("ws/a"), aRows);
  t.set(rows("ws/b"), bRows);

  const LIST = { topic: "chats", scope: "ws", groupBy: "project" };
  t.window(LIST, 10);
  t.subscribe(1, LIST);
  await t.read(u, 1);

  const runs = countStatements(t, ["ws/a", "ws/b"]);

  // Bump in-window chat `b-2` (currently ranked #6) to `now + 5000` (becomes #1 and raises `alpha` max).
  t.data.putChat("ws/b", makeRow("ws/b", "b-2", now + 5000, { mine: true, project: "alpha", thread: 3, title: "b-2 hot", running: true }));
  await t.read(u, 1);

  assert.equal(runs.get(CHAT_READS.window.name) ?? 0, 0, "0 window SQL on monotonic in-window bump");
  assert.equal(runs.get(CHAT_READS.groupLatest.name) ?? 0, 0, "0 groupLatest SQL on monotonic max bump");
  assert.equal(runs.get(CHAT_READS.counts.name) ?? 0, 0, "0 counts SQL");
  assert.equal(runs.get(CHAT_READS.groupSummary.name) ?? 0, 0, "0 groupSummary SQL");

  const after = value(t, LIST);
  const alphaGroup = after.groups.find((g: J) => g.key === "project:alpha");
  assert.ok(alphaGroup, "alpha group present");
  assert.equal(alphaGroup.items[0].id, "b-2", "b-2 re-sorted to top of alpha group");
  assert.equal(alphaGroup.latestActiveAt, Math.trunc(now + 5000), "alpha group latestActiveAt updated in RAM");

  // Directly verify `data.chatWindow` uncached (!tracking) matches live order!
  const uncachedWin = t.data.chatWindow(
    CHAT_READS.window,
    { stations: ["ws/a", "ws/b"], mine: false, hidden: 0 as const, watching: false, threads: [], sessions: [], limit: 10 },
    { mine: false, hidden: 0, watching: false, unread: false, projectMode: 0, threads: [], sessions: [], limit: 10 },
  );
  assert.equal(uncachedWin[0]!.id, "b-2");
});

test("stopped-row tick inside an unexpanded project group runs 0 grouped window SQL and 0 row wakeups", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a"], t.nowS()));
  t.store.watch(link("ws/a"), () => {});
  t.set(link("ws/a"), { state: "online" });
  t.set(rows("ws/a"), [
    makeRow("ws/a", "a-run", now, { mine: true, project: "alpha", thread: 1, running: true }),
    makeRow("ws/a", "a-stop", now - 5000, { mine: true, project: "alpha", thread: 2 }),
  ]);
  const LIST = { topic: "chats", scope: "ws", groupBy: "project" };
  t.window(LIST, 20);
  t.subscribe(1, LIST);
  await t.read(u, 1);

  const runs = countStatements(t, ["ws/a"]);
  const listedBefore = work.listed;
  t.data.putChat("ws/a", makeRow("ws/a", "a-stop", now - 4000, { mine: true, project: "alpha", thread: 2, title: "stopped title tick" }));
  await t.read(u, 1);

  assert.equal(runs.get(CHAT_READS.windowGroupsActive.name) ?? 0, 0, "0 windowGroupsActive SQL on stopped-row tick");
  assert.equal(runs.get(CHAT_READS.windowGroups.name) ?? 0, 0, "0 windowGroups SQL on stopped-row tick");
  assert.equal(work.listed - listedBefore, 0, "0 row wakeups on stopped-row tick in unexpanded group");
});

test("#chatAnswers uses LRU so 600 unrelated named reads do not evict active quiet stations", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  for (const id of ["a", "b"]) {
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
  }
  t.set(rows("ws/a"), [makeRow("ws/a", "a-0", now, { mine: true, project: "alpha", thread: 1 })]);
  t.set(rows("ws/b"), [makeRow("ws/b", "b-0", now - 1000, { mine: true, project: "beta", thread: 1 })]);

  const LIST = { topic: "chats", scope: "ws" };
  t.window(LIST, 10);
  t.subscribe(1, LIST);
  await t.read(u, 1);

  const runs = countStatements(t, ["ws/a", "ws/b"]);

  // Flood 600 unrelated `named` queries (with reactive tracking via watch on chat topics? Or directly trigger #chatRows via computed).
  // Even better: trigger `a-0` updates interleaved with 600 unrelated `named` reads, verifying `ws/b` counts stays cached (0 SQL).
  for (let i = 0; i < 600; i++) {
    // Touch a-0 once midway so ws/b's counts answer gets hit and refreshed in LRU!
    if (i === 300) {
      t.data.putChat("ws/a", makeRow("ws/a", "a-0", now + 1000, { mine: true, project: "alpha", thread: 1, title: "mid" }));
      await t.read(u, 1);
    }
    t.subscribe(100 + i, { topic: "chatRow", station: "ws/a", session: `missing-${i}` });
    t.store.unsubscribe(1, 100 + i);
  }
  runs.clear();
  // Trigger recompute on ws/a: ws/b's counts MUST hit `#chatAnswers` LRU (0 SQL for counts)!
  t.data.putChat("ws/a", makeRow("ws/a", "a-0", now + 2000, { mine: true, project: "alpha", thread: 1, title: "after flood" }));
  await t.read(u, 1);

  assert.equal(runs.get(CHAT_READS.counts.name) ?? 0, 0, "quiet station counts must not be evicted by 600 unrelated queries");
});

test("randomized 100-step differential fuzz matches fresh uncached Views across filters and groupBy=project", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  const stIds = ["a", "b"];
  t.set(workspace(), workspaceOf(stIds, t.nowS()));
  for (const id of stIds) {
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
  }

  const projects: (string | null)[] = [null, "", "alpha", "beta"];
  const allTags = [[], ["bug"], ["ops"], ["bug", "ops"]];
  const state = new Map<string, J>();

  let seed = 0xCAFEBABE;
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };

  const initA: J[] = [];
  const initB: J[] = [];
  for (let i = 0; i < 16; i++) {
    const st = i % 2 === 0 ? "ws/a" : "ws/b";
    const id = `r-${i}`;
    const doc = makeRow(st, id, now - i * 1500, {
      mine: i % 3 !== 0,
      led: i === 15,
      hidden: i === 14,
      unread: i % 4 === 0,
      pinned: i === 0 ? now + 100 : null,
      project: projects[i % projects.length]!,
      tags: allTags[i % allTags.length]!,
      running: i % 5 === 0,
      watching: i % 6 === 0,
      thread: i + 1,
    });
    state.set(`${st}\0${id}`, doc);
    if (st === "ws/a") initA.push(doc);
    else initB.push(doc);
  }
  t.set(rows("ws/a"), initA);
  t.set(rows("ws/b"), initB);

  const topics: J[] = [
    { topic: "chats", scope: "ws", groupBy: "project" },
    { topic: "chats", scope: "ws", mine: true, groupBy: "project" },
    { topic: "chats", scope: "ws", unclassified: true },
    { topic: "chats", scope: "ws", project: "alpha" },
    { topic: "chats", scope: "ws", unread: true },
    { topic: "chats", scope: "ws", tag: "bug" },
    { topic: "chats", scope: "ws", watching: true },
    { topic: "chats", scope: "ws", hidden: true },
  ];
  topics.forEach((tp, idx) => {
    t.window(tp, 6);
    t.subscribe(idx + 1, tp);
  });
  for (let idx = 0; idx < topics.length; idx++) await t.read(u, idx + 1);

  for (let step = 0; step < 100; step++) {
    const ops = 1 + rnd(3);
    for (let k = 0; k < ops; k++) {
      const i = rnd(18);
      const st = i % 2 === 0 ? "ws/a" : "ws/b";
      const id = `r-${i}`;
      const key = `${st}\0${id}`;
      const prev = state.get(key);
      const action = rnd(10);
      if (prev === undefined || action === 0) {
        const doc = makeRow(st, id, now - rnd(20) * 1000, {
          mine: rnd(2) === 0,
          led: rnd(8) === 0,
          hidden: rnd(7) === 0,
          unread: rnd(3) === 0,
          pinned: rnd(6) === 0 ? now + step * 10 : null,
          project: projects[rnd(projects.length)]!,
          tags: allTags[rnd(allTags.length)]!,
          running: rnd(4) === 0,
          watching: rnd(5) === 0,
          title: `s${step}-${id}`,
          thread: i + 1,
        });
        state.set(key, doc);
        t.data.putChat(st, doc);
      } else if (action === 1) {
        // Monotonic lastActiveAt increase
        const next = { ...prev, lastActiveAt: prev.lastActiveAt + 500 + rnd(5000), title: `inc-${step}` };
        state.set(key, next);
        t.data.putChat(st, next);
      } else if (action === 2) {
        // lastActiveAt decrease
        const next = { ...prev, lastActiveAt: Math.max(0, prev.lastActiveAt - 1000 - rnd(8000)), title: `dec-${step}` };
        state.set(key, next);
        t.data.putChat(st, next);
      } else if (action === 3) {
        // Exact tie with another row's lastActiveAt
        const anyOther = [...state.values()][rnd(state.size)]!;
        const next = { ...prev, lastActiveAt: anyOther.lastActiveAt, title: `tie-${step}` };
        state.set(key, next);
        t.data.putChat(st, next);
      } else if (action === 4) {
        // Pin / unpin
        const next = { ...prev, pinned: prev.pinned === null ? now + step * 10 : null };
        state.set(key, next);
        t.data.putChat(st, next);
      } else if (action === 5) {
        // Project change
        const next = { ...prev, project: projects[rnd(projects.length)]! };
        state.set(key, next);
        t.data.putChat(st, next);
      } else if (action === 6) {
        // Delete / archive (via set rows for that station)
        state.delete(key);
        const stRows = [...state.entries()].filter(([ek]) => ek.startsWith(`${st}\0`)).map(([, v]) => v);
        t.set(rows(st), stRows);
      } else if (action === 7) {
        // Flip unread / tags / mine / hidden / led
        const next = {
          ...prev,
          unread: !prev.unread,
          mine: rnd(2) === 0,
          tags: allTags[rnd(allTags.length)]!,
        };
        state.set(key, next);
        t.data.putChat(st, next);
      } else {
        // Title-only mutation
        const next = { ...prev, title: `t-${step}-${k}` };
        state.set(key, next);
        t.data.putChat(st, next);
      }
    }
    await t.read(u, 1);

    // Every 5 steps (and the final step), compare ALL 8 subscribed views against a brand-new fresh rig built from `state`!
    // Normalize equal-timestamp tie order inside a day/group because views.ts `#daysOf` inserts newly changed tied rows
    // after existing tied rows while SQLite `window` itself is verified 1:1 in exact order below.
    if (step % 5 === 4 || step === 99) {
      const normItems = (xs: J[]) =>
        [...xs].sort((a, b) => {
          const pa = a.pinned === true ? 1 : 0;
          const pb = b.pinned === true ? 1 : 0;
          if (pa !== pb) return pb - pa;
          if ((a.lastActiveAt ?? 0) !== (b.lastActiveAt ?? 0)) return (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0);
          return `${a.station}\0${a.id}` < `${b.station}\0${b.id}` ? -1 : 1;
        });
      const normView = (v: J) => ({
        ...v,
        days: (v.days ?? []).map((d: J) => ({ ...d, items: normItems(d.items ?? []) })),
        ...(v.groups !== undefined ? { groups: v.groups.map((g: J) => ({ ...g, items: normItems(g.items ?? []) })) } : {}),
      });
      // Exact 1:1 SQLite order check for `window` and `groupLatest` against uncached SQLite (!tracking) on `t.data`
      const baseP = { stations: ["ws/a", "ws/b"], mine: false, hidden: 0 as const, watching: false, threads: [], sessions: [], limit: 6 };
      const freshWin = t.data.chatWindow(CHAT_READS.window, baseP, { mine: false, hidden: 0, watching: false, unread: false, projectMode: 0, threads: [], sessions: [], limit: 6 });
      const rawWin = t.data.chatFound(CHAT_READS.window, baseP, () => false);
      assert.deepEqual(
        freshWin.map((r) => [r.station, r.id, r.cols]),
        rawWin.map((r) => [r.station, r.id, r.cols]),
        `step ${step} chatWindow diverged from raw SQLite`,
      );

      const fresh = setup();
      const fu = ui();
      const deltaMs = t.host.nowMs() - fresh.host.nowMs();
      if (deltaMs > 0) await fresh.host.time.pass(deltaMs);
      fresh.set(workspace(), workspaceOf(stIds, fresh.nowS()));
      for (const id of stIds) {
        fresh.store.watch(link(`ws/${id}`), () => {});
        fresh.set(link(`ws/${id}`), { state: "online" });
        const st = `ws/${id}`;
        const stRows = [...state.entries()].filter(([ek]) => ek.startsWith(`${st}\0`)).map(([, v]) => v);
        fresh.set(rows(st), stRows);
      }
      for (let idx = 0; idx < topics.length; idx++) {
        fresh.window(topics[idx]!, 6);
        fresh.subscribe(idx + 1, topics[idx]!);
      }
      await fresh.read(fu, 1);
      for (let idx = 0; idx < topics.length; idx++) {
        const liveVal = value(t, topics[idx]!);
        const freshVal = value(fresh, topics[idx]!);
        assert.deepEqual(normView(liveVal), normView(freshVal), `step ${step} topic ${JSON.stringify(topics[idx])} diverged from fresh SQLite`);
      }
    }
  }
});

test("SQLite commit rollback invalidates live chatWindow and chatGroupLatest caches instead of retaining uncommitted values", async () => {
  const t = setup();
  const u = ui();
  t.set(workspace(), workspaceOf(["a"], t.nowS()));
  t.store.watch(link("ws/a"), () => {});
  t.set(link("ws/a"), { state: "online" });

  const now = t.host.nowMs();
  const r0 = makeRow("ws/a", "c-0", now - 1000, { mine: true, project: "alpha", title: "Top", thread: 1 });
  const r1 = makeRow("ws/a", "c-1", now - 2000, { mine: true, project: "beta", title: "Second", thread: 2 });
  t.set(rows("ws/a"), [r0, r1]);

  const flatTopic = { topic: "chats", scope: "ws", mine: true };
  const grpTopic = { topic: "chats", scope: "ws", mine: true, groupBy: "project" };
  t.window(flatTopic, 10);
  t.window(grpTopic, 10);
  t.subscribe(1, flatTopic);
  t.subscribe(2, grpTopic);
  await t.read(u, 1);
  await t.read(u, 2);

  const flatBefore = value(t, flatTopic);
  const grpBefore = value(t, grpTopic);
  assert.deepEqual(flatBefore.days.flatMap((d: J) => d.items.map((x: J) => x.id)), ["c-0", "c-1"]);
  assert.deepEqual(grpBefore.groups.map((g: J) => g.project), ["alpha", "beta"]);

  // Inject SQLITE_FULL on the next COMMIT while bumping `c-1` above `c-0` (would move `c-1` to #1 and `beta` above `alpha`).
  const db = t.data.of("ws/a")!;
  const origExec = db.sql.exec.bind(db.sql);
  let failOnce = true;
  db.sql.exec = (sql: string) => {
    if (failOnce && sql === "COMMIT") {
      failOnce = false;
      throw new SqlError("database or disk is full", "full");
    }
    return origExec(sql);
  };
  try {
    t.data.putChat("ws/a", { ...r1, lastActiveAt: now + 50_000, title: "Rolled back" });
    await db.committed;
    await t.read(u, 1);
    await t.read(u, 2);
  } finally {
    db.sql.exec = origExec;
  }

  assert.equal(failOnce, false, "expected injected COMMIT rollback to fire");
  const flatAfter = value(t, flatTopic);
  const grpAfter = value(t, grpTopic);
  assert.deepEqual(flatAfter.days.flatMap((d: J) => d.items.map((x: J) => x.id)), ["c-0", "c-1"]);
  assert.deepEqual(grpAfter.groups.map((g: J) => g.project), ["alpha", "beta"]);
  const baseP = { stations: ["ws/a"], mine: true, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit: 10 };
  const liveWin = t.data.chatWindow(CHAT_READS.windowMine, baseP, { mine: true, hidden: 0, watching: false, unread: false, projectMode: 0, threads: [], sessions: [], limit: 10 });
  assert.deepEqual(liveWin.map((r) => [r.id, r.cols[1]]), [["c-0", now - 1000], ["c-1", now - 2000]]);
});

test("visible windows merge tied station streams in caller order and bound the rows read", () => {
  const t = setup();
  const ids = ["a", "b", "c", "other"];
  t.set(workspace(), workspaceOf(ids, t.nowS()));
  for (const id of ids) t.set(rows("ws/" + id), []);
  const db = t.data.of("ws/a")!;
  db.sql.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
    INSERT INTO chat(station,id,archived,ord,pinned_at,last_active,mine,json)
    SELECT CASE i%4 WHEN 0 THEN 'ws/other' WHEN 1 THEN 'ws/c' WHEN 2 THEN 'ws/a' ELSE 'ws/b' END,
      printf('%05d',i),0,(i*37%71)/3.0,CASE WHEN i%7<>0 THEN 100 END,42,i%3,
      CASE i%11 WHEN 1 THEN '{"hidden":true}' WHEN 2 THEN '{"opener":{"led":true}}' ELSE '{}' END FROM seq`);
  const all = db.sql.all.bind(db.sql);
  const seen: string[] = [];
  let fetched = 0;
  db.sql.all = (stmt, params) => {
    const got = all(stmt, params);
    seen.push(stmt);
    fetched += got.length;
    return got;
  };
  for (const mine of [false, true]) for (const limit of [1, 30, 90, 512]) {
    const p = { stations: ["ws/b", "ws/a", "ws/b"], mine, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit };
    const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
    const expected = db.chatCounted(read, p);
    seen.length = fetched = 0;
    const actual = t.data.chatWindow(read, p, { ...p, unread: false });
    assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
    assert.ok(seen.some((s) => s.includes("INDEXED BY chat_visible")), "a tie at the cutoff needs a station seek");
    assert.ok(fetched <= 4 * limit + 3, String(fetched));
  }
});

test("empty stations keep pending items and their first listed row wakes the live window", async () => {
  const t = setup();
  const list = ui();
  const topic = { topic: "chats", scope: "ws", mine: true };
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  for (const id of ["a", "b"]) {
    t.store.watch(link("ws/" + id), () => {});
    t.set(link("ws/" + id), { state: "online" });
    t.set(rows("ws/" + id), []);
  }
  t.subscribe(1, topic);
  await t.read(list, 1);
  const ids = () => value(t, topic).days.flatMap((d: J) => d.items.map((x: J) => x.id));
  assert.deepEqual(ids(), []);
  const key = t.views.local.pendingNew("ws/b", { runtime: "claude" });
  t.views.local.pendingQueue(key, { text: "hello", attachments: [], quotes: [] });
  await t.read(list, 1);
  assert.deepEqual(ids(), [key]);
  t.data.putChat("ws/a", makeRow("ws/a", "first", t.host.nowMs() - 1000));
  await t.read(list, 1);
  assert.deepEqual(ids(), [key, "first"]);
});

test("visible windows match full SQL with ties, overlays, exact counts and sparse selections", () => {
  const t = setup();
  t.set(workspace(), workspaceOf(["a", "b", "c"], t.nowS()));
  const db = t.data.of("ws/a")!;
  let seed = 0x2aabbcc;
  const random = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  const addresses = ["ws/b", "ws/a", "ws/c"];
  for (let i = 0; i < 90; i++) {
    db.sql.run("INSERT INTO chat(station,id,archived,ord,thread,session,last_active,pinned_at,mine,json) VALUES (?,?,0,?,?,?,?,?,?,?)",
      [addresses[i % 3]!, String(i), random(10) / 3, i, String(i), 8, 20, 1, "{}"]);
  }
  const ask = (stations: string[], mine: boolean, limit: number, threads: string[], sessions: string[]) => {
    const p = { stations, mine, hidden: 0 as const, watching: false, threads, sessions, projectMode: 0 as const, limit };
    const read = mine ? CHAT_READS.windowMine : CHAT_READS.window;
    const expected = db.chatCounted(read, p);
    const counts = new Map(stations.map((station) => [station, { n: Number(db.chatCounted(CHAT_READS.counts, { ...p, station })[0]![0]) }]));
    const actual = t.data.chatWindow(read, p, { ...p, unread: false }, counts);
    assert.deepEqual(actual.map((x) => [x.station, Number(x.archived), x.id, ...x.cols]), expected);
  };
  for (const n of [89, 90, 91]) ask(addresses, true, n, [], []);
  ask([...addresses, ...Array.from({ length: 197 }, (_, i) => "ws/empty" + i)], false, 30, [], []);
  for (let i = 0; i < 80; i++) {
    const row = random(90);
    db.sql.run("UPDATE chat SET pinned_at=?, last_active=?, mine=?, json=? WHERE station=? AND id=?",
      [random(2) ? null : random(4), random(8), random(3), ["{}", '{"opener":{"led":true}}', '{"hidden":true}'][random(3)]!, addresses[row % 3]!, String(row)]);
    ask(i % 3 === 0 ? ["ws/c", "ws/a"] : addresses, i % 2 === 0, random(70) + 1,
      i % 5 === 0 ? ["ws/b\u00010"] : [], i % 7 === 0 ? ["ws/a\u00011"] : []);
  }
});

test("full mine windows admit a formerly cold row and break ties in a batch without a reread", async () => {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  const topic = { topic: "chats", scope: "ws", mine: true };
  const p = { stations: ["ws/a", "ws/b"], mine: true, hidden: 0 as const, watching: false, projectMode: 0 as const, threads: [], sessions: [], limit: 10 };
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  const row = (station: string, i: number, delta: number) => makeRow(station, station.slice(-1) + i, now + delta, { thread: i + 1 });
  for (const st of p.stations) {
    t.store.watch(link(st), () => {});
    t.set(link(st), { state: "online" });
    t.set(rows(st), Array.from({ length: 15 }, (_, i) => row(st, i, -i * 1000)));
  }
  t.window(topic, p.limit);
  t.subscribe(1, topic);
  const db = t.data.of("ws/a")!;
  const original = db.chatCounted.bind(db);
  const check = async () => {
    await t.read(u, 1);
    const ids = value(t, topic).days.flatMap((d: J) => d.items.map((x: J) => x.id));
    assert.deepEqual(ids, original(CHAT_READS.windowMine, p).map((r) => r[2]));
  };
  await check();
  const runs = countStatements(t, p.stations);
  // a12 ties b4 on time but wins by station. At the same time b12 loses by ord.
  t.data.putChat("ws/b", row("ws/b", 12, -4000));
  await check();
  t.data.putChat("ws/a", row("ws/a", 12, -4000));
  await check();
  db.batch(() => {
    // The first change pushes a12 out. The second puts it back in ahead of a13.
    t.data.putChat("ws/a", row("ws/a", 13, 1000));
    t.data.putChat("ws/a", row("ws/a", 12, 2000));
  });
  await check();
  assert.equal(runs.get(CHAT_READS.windowMine.name) ?? 0, 0);
  db.batch(() => {
    t.data.putChat("ws/a", row("ws/a", 14, 3000));
    t.data.dropChat("ws/a", "a12");
    t.data.putChat("ws/a", row("ws/a", 13, -8000));
  });
  await check();
});
