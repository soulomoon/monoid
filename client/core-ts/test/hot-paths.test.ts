// The paths a phone was found slow on (Cloud Trace of android 0.1.10174 and 0.1.10188, 2026-11-18), each held to what
// takes its cost away:
// - a station's link catching up after the network came back (station/sync.ts `#catching`, 14 batches in a minute) made
//   the chat list again whole each time, 168 ms a time: what a link says is said of the stations alone (views.ts
//   #chatsOf), the window not read again and its days the same objects;
// - one chat of one station starting its work read every station's counts again: each station's are read and kept by
//   themselves (chat-reads.ts `counts`);
// - a chat archived on one station counted every station's archive again: each station's archive is counted and kept by
//   itself (chat-reads.ts `archivedCount`);
// - a chat's outline read all of its entries (672 KB, its agents' replies most of them) for its people's few: it reads
//   theirs and their edits alone (account.ts peopleEntries), and makes the outline the whole of them made.
// HOT_PATHS_PRINT=1 prints what each took (bench/hot-paths.ts compares them with a core from before).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { merge } from "../src/entries.ts";
import { KEPT } from "../src/db/kept.ts";
import { ensureSaid } from "../src/db/schema.ts";
import { current as currentLang, holdLanguage, setCurrent as setLanguage, t as words } from "../src/i18n.ts";
import { forgetMarkdownHere, markdown, mdKey, olderMdKeys, refreshMarkdown } from "../src/markdown.ts";
import { spent, spentClock } from "../src/spent.ts";
import { boundedKept, ed25519Ok, forgetVerifiedHere, keepVerified, VERIFIED_KEPT_MOST } from "../src/vault/verified.ts";
import { work } from "../src/work.ts";
import { link, overview, rows, sessions, setup, threads, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const print = process.env.HOT_PATHS_PRINT === "1";
const agent = (key: string, running = false): J => ({ key, connect: "c1", profile: "p1", runtime: "claude", model: "opus", effort: null, process: running ? "running" : "cold", pending: 0, lastTurn: null });
function row(station: string, i: number, at: number, running = false): J {
  const id = `${station.split("/")[1]}-${i}`;
  return { id, session: id, thread: i + 1, title: `${id} 的标题`, agents: [agent(id, running)], last: null, unread: false, mine: false, lastActiveAt: Math.trunc(at), connect: null, origin: null };
}
const workspaceOf = (ids: string[], nowS: number): J => ({ id: "ws", stations: ids.map((id) => ({ id, name: id, last_seen: Math.trunc(nowS), version: "0.4.0" })) });
const LIST = { topic: "chats", scope: "ws" };
const value = (t: ReturnType<typeof setup>, topic: J): J => {
  const v = t.store.value(topic);
  return v !== undefined && "ok" in v ? v.ok : undefined;
};

/// A rig of `ids` stations of `per` chats each, its chat list shown with a window of 30.
async function listed(ids: string[], per: number) {
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(ids, t.nowS()));
  ids.forEach((id, s) => {
    // (the links kept as a page shows them: a topic nothing watches is let go of)
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
    t.set(rows(`ws/${id}`), Array.from({ length: per }, (_, i) => row(`ws/${id}`, i, now - (i * ids.length + s) * 60_000)));
  });
  t.window(LIST, 30);
  t.subscribe(1, LIST);
  await t.read(u, 1);
  return { t, u, now };
}

/// The statements a declared read of the chat table runs, by its name and station (each AccountDb's `chatCounted`).
function statements(t: ReturnType<typeof setup>, stations: string[]): Map<string, number> {
  const runs = new Map<string, number>();
  for (const st of stations) {
    const db = t.data.of(st) as J;
    const was = db.chatCounted.bind(db);
    // (the databases are one here, the account's: each counted once)
    if (db.__counted) continue;
    db.__counted = true;
    db.chatCounted = (read: J, p: J) => {
      const key = `${read.name} ${p.station ?? (p.stations ?? []).join(",")}`;
      runs.set(key, (runs.get(key) ?? 0) + 1);
      return was(read, p);
    };
  }
  return runs;
}

test("a_links_catching_up_makes_nothing_of_the_chat_list_again_but_what_it_says_of_the_stations", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const { t, u } = await listed(ids, 60);
  const was = value(t, LIST);
  assert.equal(was.days.flatMap((d: J) => d.items).length, 30);
  assert.ok(was.more > 0);
  const listedWas = work.listed;
  let found = 0;
  const chatFound = t.data.chatFound.bind(t.data);
  t.data.chatFound = ((read: J, p: J, wants?: J) => {
    found++;
    return chatFound(read, p, wants);
  }) as typeof t.data.chatFound;
  const chatWindow = t.data.chatWindow.bind(t.data);
  t.data.chatWindow = ((read: J, p: J, filter: J) => {
    found++;
    return chatWindow(read, p, filter);
  }) as typeof t.data.chatWindow;
  const runs = statements(t, ids.map((id) => `ws/${id}`));
  const started = performance.now();
  // Twenty batches of a link catching up, 40 chats behind to none; then another station's link coming back.
  const said: (string | null)[] = [];
  for (let behind = 40; behind >= 0; behind -= 2) {
    t.set(link("ws/a"), { state: "online", catching: behind });
    await t.read(u, 1);
    said.push(value(t, LIST).syncing ?? null);
  }
  t.set(link("ws/b"), { state: "reconnecting", message: "断了" });
  await t.read(u, 1);
  const down = value(t, LIST);
  assert.equal(down.stations.find((s: J) => s.station === "ws/b").state, "connecting");
  t.set(link("ws/b"), { state: "online" });
  await t.read(u, 1);
  const took = performance.now() - started;
  const now = value(t, LIST);
  assert.equal(work.listed - listedWas, 0, "no row made again");
  assert.equal(found, 0, "the window not read again");
  assert.deepEqual([...runs], [], "no statement run");
  assert.equal(now.days, was.days, "its days the same objects");
  assert.equal(down.days, was.days);
  assert.equal(now.more, was.more);
  // What the stations say followed the links: how many are left as they came, none at the end.
  assert.equal(said[0], words("core-views.station.syncing_left", { n: 40 }));
  assert.equal(said[1], words("core-views.station.syncing_left", { n: 38 }));
  assert.equal(said.at(-1), null);
  assert.equal(now.stations.find((s: J) => s.station === "ws/b").state, "online");
  if (print) console.log(`22 changes of links, 6 stations of 60 chats, a window of 30: ${took.toFixed(1)} ms`);
});

test("one_stations_chat_starting_its_work_reads_that_stations_counts_alone", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const { t, u, now } = await listed(ids, 20);
  const runs = statements(t, ids.map((id) => `ws/${id}`));
  // One chat of station c, below the window, starts its work: its row's state, which the window does not read.
  const st = "ws/c";
  const all = Array.from({ length: 20 }, (_, i) => row(st, i, now - (i * ids.length + 2) * 60_000, i === 19));
  t.set(rows(st), all);
  await t.read(u, 1);
  const counted = [...runs].filter(([k]) => k.startsWith("$chat-counts "));
  assert.deepEqual(counted, [[`$chat-counts ${st}`, 1]], "only its station's counts read again");
  assert.equal([...runs].filter(([k]) => k.startsWith("$chat-window ")).length, 0, "the window not read again");
  assert.equal(value(t, LIST).glyph !== undefined, true);
});

test("one_stations_chat_archived_counts_that_stations_archive_alone", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const { t, now } = await listed(ids, 4);
  const archivedOf = (id: string, n: number) => Array.from({ length: n }, (_, i) => ({ ...row(`ws/${id}`, 100 + i, now - (i * ids.length + 1) * 60_000), archived: { at: now - i * 60_000, by: "manual" } }));
  for (const id of ids) t.set({ topic: "archivedRows", station: `ws/${id}` }, archivedOf(id, 5));
  const shown = ui();
  const ARCHIVE = { topic: "archive", scope: "ws", limit: 10 };
  t.subscribe(2, ARCHIVE);
  await t.read(shown, 2);
  assert.equal(value(t, ARCHIVE).total, 30);
  const runs = statements(t, ids.map((id) => `ws/${id}`));
  // One chat more archived on station c.
  const st = "ws/c";
  t.set({ topic: "archivedRows", station: st }, archivedOf("c", 6));
  await t.read(shown, 2);
  assert.equal(value(t, ARCHIVE).total, 31);
  const counted = [...runs].filter(([k]) => k.startsWith("$chat-archived-count "));
  assert.deepEqual(counted, [[`$chat-archived-count ${st}`, 1]], "only its station's archive counted again");
});

test("a_chats_outline_reads_its_peoples_messages_and_their_edits_alone_and_is_what_all_of_them_make", async () => {
  const t = setup({ all: true });
  const u = ui();
  const st = "ws/st";
  t.set(workspace(), workspaceOf(["st"], t.nowS()));
  t.set(link(st), { state: "online" });
  const at = Date.UTC(2026, 0, 5, 9, 30);
  const long = `## 改了什么\n\n${"这一段说的是列表为什么跳了一下，以及怎么改的：先量，再改，最后对比前后。".repeat(40)}\n\n\`\`\`ts\nconst x = 1;\n\`\`\``;
  const entries: [number, J][] = [];
  const people: number[] = [];
  for (let n = 1; n <= 500; n++) {
    const person = n % 25 === 1;
    if (person) people.push(n);
    entries.push([n, { thread: 7, n, kind: "message", ts: `${n}.0`, authorKind: person ? "person" : "agent", author: person ? "a@x.com" : "k1", authorName: null, text: person ? `第 ${n} 句` : long, at: at + n * 60_000 }]);
  }
  // Edits of two people's messages and of an agent's.
  const edits: [number, J][] = [
    [501, { thread: 7, n: 501, kind: "edit", target: people[3], ts: "501.0", authorKind: "person", author: "a@x.com", text: "改过的话", at: at + 501 * 60_000 }],
    [502, { thread: 7, n: 502, kind: "edit", target: 2, ts: "502.0", authorKind: "agent", author: "k1", text: long, at: at + 502 * 60_000 }],
    [503, { thread: 7, n: 503, kind: "edit", target: people[5], ts: "503.0", authorKind: "person", author: "a@x.com", text: "又改了", at: at + 503 * 60_000 }],
  ];
  t.data.putItems("entry", st, "7", [...entries, ...edits]);
  // What all of them make (entries.ts merge), its people's.
  const whole = (upTo: number) => merge([...t.data.logRange("entry", st, "7", 1, upTo).values()]).filter((m: J) => m.authorKind === "person");
  const db = t.data.of(st) as J;
  let bytes = 0;
  const all = db.sql.all.bind(db.sql);
  db.sql.all = (q: string, p?: J) => {
    const out = all(q, p);
    for (const r of out) for (const c of r) if (typeof c === "string") bytes += c.length;
    return out;
  };
  const rowsWas = work.logRows;
  const started = performance.now();
  t.subscribe(1, { topic: "chatOutline", station: st, thread: 7 });
  await t.read(u, 1);
  const took = performance.now() - started;
  const read = work.logRows - rowsWas;
  db.sql.all = all;
  assert.equal(read, 0, "chatOutline reads covering index entry_person only, zero full entry JSON rows");
  assert.ok(bytes < 512, `${bytes} characters read from covering index`);
  const plan = db.sql
    .all(
      "EXPLAIN QUERY PLAN SELECT n, json_extract(json, '$.at'), json_extract(json, '$.author') FROM entry INDEXED BY entry_person WHERE station = ? AND thread = ? AND n BETWEEN 1 AND ? AND json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person' ORDER BY n",
      [st, 7, 503],
    )
    .map((r: J) => String(r[3]))
    .join(" | ");
  assert.match(plan, /USING COVERING INDEX entry_person/, `expected covering index plan, got: ${plan}`);
  assert.doesNotMatch(plan, /TEMP B-TREE/, `expected no temp B-tree, got: ${plan}`);
  const seqs = (v: J) => v.days.flatMap((d: J) => d.seqs);
  assert.deepEqual(seqs(u.value), whole(503).map((m: J) => m.seq));
  assert.equal(u.value.count, people.length);
  // What it then holds is what all of them make: as they are, after another edit and a person's message more.
  t.data.putItems("entry", st, "7", [[504, { thread: 7, n: 504, kind: "edit", target: people[0], ts: "504.0", authorKind: "person", author: "a@x.com", text: "第一句改了", at: at + 504 * 60_000 }]]);
  t.data.putItems("entry", st, "7", [[505, { thread: 7, n: 505, kind: "message", ts: "505.0", authorKind: "person", author: "b@x.com", authorName: "Bo", text: "我也说一句", at: at + 505 * 60_000 }]]);
  await t.read(u, 1);
  assert.deepEqual(seqs(u.value), whole(505).map((m: J) => m.seq));
  assert.equal(u.value.count, people.length + 1);
  // Targeted peopleEntriesOf fetches only requested seqs + their edits, never the whole chat.
  const targeted = t.data.peopleEntriesOf(st, 7, 505, [people[0]!, 505]);
  const targetedMerged = merge([...targeted.held.keys()].sort((a, b) => a - b).map((n) => targeted.held.get(n))).filter((m: J) => m.authorKind === "person");
  assert.deepEqual(targetedMerged.map((m: J) => [m.seq, m.text]), [[people[0], "第一句改了"], [505, "我也说一句"]]);
  assert.deepEqual(targeted.edits.get(people[0]!), [504]);
  assert.equal(targeted.edits.has(people[3]!), false, "edits for unrequested seqs are not loaded");
  // And what it reads of them, made as all of them are.
  const peopleNow = t.data.peopleEntries(st, 7, 505);
  const made = merge([...peopleNow.held.keys()].sort((a, b) => a - b).map((n) => peopleNow.held.get(n))).filter((m: J) => m.authorKind === "person");
  assert.deepStrictEqual(made, whole(505));
  const editsAll = new Map<number, number[]>();
  for (const [n, e] of t.data.logRange("entry", st, "7", 1, 505) as Map<number, J>) if (e.kind === "edit") editsAll.set(e.target, [...(editsAll.get(e.target) ?? []), n]);
  assert.deepStrictEqual(peopleNow.edits, editsAll);
  if (print) console.log(`a chat of 505 entries, ${people.length + 1} of its people: its outline first made in ${took.toFixed(1)} ms, ${read} entries and ${bytes} characters read`);
});

test("volatile_overview_updates_do_not_rebuild_chat_list_rows_while_move_and_slack_users_still_do", async () => {
  const ids = ["a", "b", "c", "d"];
  const { t, u, now } = await listed(ids, 20);
  const ov = (extra: Record<string, unknown> = {}) => ({
    counts: { running: 0, total: 20 },
    interrupted: [],
    features: [],
    connects: [],
    slackUsers: ["U1"],
    move: null,
    ...extra,
  });
  for (const id of ids) t.set(overview(`ws/${id}`), ov());
  await t.read(u, 1);

  const was = value(t, LIST);
  const listedWas = work.listed;
  let found = 0;
  const chatFound = t.data.chatFound.bind(t.data);
  t.data.chatFound = ((read: J, p: J, wants?: J) => {
    found++;
    return chatFound(read, p, wants);
  }) as typeof t.data.chatFound;
  const chatWindow = t.data.chatWindow.bind(t.data);
  t.data.chatWindow = ((read: J, p: J, filter: J) => {
    found++;
    return chatWindow(read, p, filter);
  }) as typeof t.data.chatWindow;
  const runs = statements(t, ids.map((id) => `ws/${id}`));

  // Volatile overviewPart fields (`counts.running`, `interrupted`, `features`, `connects`) must only wake `#chatsOf`,
  // never `#chatsMadeKept` / SQLite reads / row rebuilding.
  for (let k = 1; k <= 5; k++) {
    t.set(overview("ws/a"), ov({
      counts: { running: k, total: 20 },
      interrupted: k % 2 === 1 ? [{ key: "a-0", title: "被打断的会话" }] : [],
      features: k >= 3 ? ["projects"] : [],
      connects: [{ id: "slack-1", kind: "slack", connection: { state: "connected", workspace: "T1" } }],
    }));
    await t.read(u, 1);
  }
  const afterVolatile = value(t, LIST);
  assert.equal(work.listed - listedWas, 0, "no row made again on volatile overview updates");
  assert.equal(found, 0, "the window not read again on volatile overview updates");
  assert.deepEqual([...runs], [], "no chat SQL statement run on volatile overview updates");
  assert.equal(afterVolatile.days, was.days, "days array stays the exact same reference");
  assert.equal(afterVolatile.projects, true, "chatsOf still reflects volatile overview fields (projects)");

  // Changing `move` or `slackUsers` in overview MUST still reach `#chatsMade`.
  t.set(overview("ws/a"), ov({
    counts: { running: 5, total: 20 },
    features: ["projects"],
    move: { failed: [{ chat: "a-0", target: "ws/b", error: "disk full" }] },
  }));
  await t.read(u, 1);
  const foundAfterMove = found;
  assert.ok(foundAfterMove > 0, "overview.move change must wake #chatsMade");

  t.set(overview("ws/a"), ov({
    counts: { running: 5, total: 20 },
    features: ["projects"],
    move: { failed: [{ chat: "a-0", target: "ws/b", error: "disk full" }] },
    slackUsers: ["U1", "U2"],
  }));
  await t.read(u, 1);
  assert.ok(found > foundAfterMove, "overview.slackUsers change must wake #chatsMade");

  // Updating a chat row records `chats.rows` in `spent` so Pending-path recomputations are visible in core.flush spans.
  let fakeNow = 1000;
  spentClock(() => (fakeNow += 5));
  const beforeRowsMs = spent["chats.rows"] ?? 0;
  try {
    t.set(rows("ws/a"), Array.from({ length: 20 }, (_, i) => ({
      ...row("ws/a", i, now - (i * ids.length) * 60_000, i === 0),
      ...(i === 0 ? { title: "更新后的标题", lastActiveAt: Math.trunc(now + 60_000) } : {}),
    })));
    await t.read(u, 1);
    assert.ok((spent["chats.rows"] ?? 0) > beforeRowsMs, "chats.rows spent bucket must record #chatsMade time");
  } finally {
    spentClock(() => 0);
  }
});

test("untracked_list_row_key_reuses_same_overviewPart_without_rescanning_slackUsers", () => {
  const t = setup();
  const st = "ws/a";
  const wPrefs = t.store.watch({ topic: "prefs" }, () => {});
  t.set(workspace(), { id: "ws", stations: [{ id: "a", name: "a", last_seen: t.nowS(), version: "0.4.0" }] });
  t.set(overview(st), { slackUsers: ["U1", "U2"] });
  const orig = t.data.overviewPart(st) as Record<string, unknown>;
  let filters = 0;
  const users = Object.assign([...(orig.slackUsers as string[])], {
    filter(...args: Parameters<string[]["filter"]>) {
      filters++;
      return Array.prototype.filter.apply(this, args);
    },
  });
  const part = { ...orig, slackUsers: users };
  const origRead = t.data.overviewPart.bind(t.data);
  t.data.overviewPart = ((station: string) => (station === st ? part : origRead(station))) as typeof t.data.overviewPart;
  const maker = t.data.of(st)?.kept.maker(KEPT.listRow);
  assert.ok(maker, "listRow maker must exist");
  const firstKey = maker.key([st, "0"]);
  assert.ok(firstKey, "listRow key must be produced");
  assert.equal(filters, 1, "initial overviewPart read scans slackUsers once");
  filters = 0;
  for (let i = 0; i < 100; i++) {
    assert.equal(maker.key([st, String(i)]), firstKey, "unchanged overviewPart keeps exact same listRow key");
  }
  assert.equal(filters, 0, "repeated untracked maker.key on same overviewPart must not re-filter slackUsers");
  wPrefs.drop();
});

test("chat_opened_memoized_across_parent_streaming_and_row_updates", async () => {
  const t = setup();
  const u = ui();
  const st = "ws/a";
  const st2 = "ws/b";
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a", "b"], t.nowS()));
  t.set(overview(st), {});
  t.set(overview(st2), {});
  t.set({ topic: "prefs" }, { lang: "zh" });

  // Parent chat opened 60 sub-chats: 20 listed + 40 archived.
  const openedList = Array.from({ length: 60 }, (_, i) => ({
    station: "a",
    session: `sub-${i}`,
    title: `子会话 ${i}`,
    led: i % 3 === 0,
  }));
  const subRows = Array.from({ length: 20 }, (_, i) => ({
    id: `sub-${i}`,
    session: `sub-${i}`,
    thread: 100 + i,
    title: `运行中子会话 ${i}`,
    agents: [agent(`sub-${i}`, i === 0)],
    last: null,
    unread: false,
    mine: false,
    lastActiveAt: Math.trunc(now - i * 1_000),
    connect: null,
    origin: null,
  }));
  const archivedSubs = Array.from({ length: 40 }, (_, i) => ({
    id: `sub-${20 + i}`,
    session: `sub-${20 + i}`,
    thread: 200 + i,
    title: `归档子会话 ${20 + i}`,
    agents: [agent(`sub-${20 + i}`, false)],
    last: null,
    unread: false,
    mine: false,
    lastActiveAt: Math.trunc(now - (20 + i) * 1_000),
    archivedAt: Math.trunc(now - i * 1_000),
    connect: null,
    origin: null,
  }));
  const parentRow = (extra: Record<string, unknown> = {}): J => ({
    id: "parent-0",
    session: "parent-0",
    thread: 7,
    title: "主控会话",
    agents: [agent("parent-0", true)],
    last: { seq: 1, text: "初始消息" },
    unread: false,
    mine: true,
    lastActiveAt: Math.trunc(now),
    connect: null,
    origin: null,
    opened: openedList.map((o) => ({ ...o })),
    ...extra,
  });

  const msgEntry = (seq: number, text: string, at: number): J => ({
    seq,
    thread: 7,
    ts: `9.${String(seq).padStart(6, "0")}`,
    kind: "message",
    authorKind: "agent",
    author: "parent-0",
    authorName: null,
    text,
    attachments: [],
    quotes: [],
    declared: null,
    createdAt: Math.trunc(at),
    editedAt: null,
  });
  const parentThread: J = {
    id: 7,
    surface: "ember",
    channel: "EMBER",
    channelName: null,
    threadTs: "7.0",
    title: "主控会话",
    home: "parent-0",
    createdAt: Math.trunc(now) - 10,
    creator: null,
    sessions: [{ key: "parent-0", thread: 7, surface: "ember", role: "primary", addedAt: Math.trunc(now) - 10 }],
    last: 1,
    lastMessage: msgEntry(1, "第一句", now),
    read: 0,
    unread: 0,
    people: [],
    firstText: null,
  };
  let findByIdsCalls = 0;
  const origFindByIds = t.data.chatFindByIds.bind(t.data);
  t.data.chatFindByIds = ((targets: J, opts?: J) => {
    findByIdsCalls++;
    return origFindByIds(targets, opts);
  }) as typeof t.data.chatFindByIds;

  const CHAT = { topic: "chat", station: st, thread: 7, session: null };
  t.set(sessions(st), [agent("parent-0", true)]);
  t.set(rows(st), [parentRow(), ...subRows]);
  t.set({ topic: "archivedRows", station: st }, archivedSubs);
  t.set(threads(st), [parentThread]);
  t.subscribe(1, CHAT);
  t.set({ topic: "thread", station: st, thread: 7 }, {
    first: 1,
    last: 1,
    entries: [msgEntry(1, "第一句", now)],
    thread: parentThread,
  });
  await t.read(u, 1);
  const firstView = value(t, CHAT);
  assert.ok(firstView, "chat view must hydrate");
  assert.equal(firstView.opened.length, 60);
  const initCalls = findByIdsCalls;
  assert.ok(initCalls >= 1, "initial open runs chatFindByIds");

  // 1) Parent chat streams 10 new messages AND updates parent row (`last`/`lastActiveAt`) with structurally identical `opened`:
  //    `#opened` must do 0 SQLite/chatFindByIds work and keep the exact same `opened` array reference.
  let fakeNow = 1000;
  spentClock(() => (fakeNow += 5));
  const spentBefore = spent["chat.opened"] ?? 0;
  try {
    const streamed: J[] = [msgEntry(1, "第一句", now)];
    for (let k = 2; k <= 11; k++) {
      streamed.push(msgEntry(k, `流式消息 ${k}`, now + k * 100));
      t.set({ topic: "thread", station: st, thread: 7 }, { first: 1, last: k, entries: [...streamed], thread: { ...parentThread, last: k, lastMessage: streamed[streamed.length - 1] } });
      t.set(rows(st), [parentRow({ last: { seq: k, text: `流式消息 ${k}` }, lastActiveAt: Math.trunc(now + k * 100) }), ...subRows]);
      await t.read(u, 1);
    }
    const afterStream = value(t, CHAT);
    assert.equal(findByIdsCalls, initCalls, "streaming parent messages and parent row metadata must not re-run chatFindByIds");
    assert.equal(spent["chat.opened"] ?? 0, spentBefore, "cached #opened hit must not record recomputation time");
    assert.equal(afterStream.opened, firstView.opened, "unchanged opened list preserves exact array reference");
  } finally {
    spentClock(() => 0);
  }

  // 2) Mutating a sub-chat's title MUST invalidate and recompute `#opened`.
  subRows[0] = { ...subRows[0], title: "改名后的子会话 0" };
  t.set(rows(st), [parentRow({ last: { seq: 11, text: "流式消息 11" } }), ...subRows]);
  await t.read(u, 1);
  const afterRename = value(t, CHAT);
  assert.equal(findByIdsCalls, initCalls + 1, "sub-chat title change must recompute #opened once");
  assert.equal(afterRename.opened.find((x: J) => x.session === "sub-0")?.title, "改名后的子会话 0");

  // 3) Moving a sub-chat to another station (`putMoved`) MUST invalidate and follow `chatNow`.
  t.data.putMoved(st, "sub-1", { station: st2, thread: 101, there: 501, at: Math.trunc(now) });
  await t.read(u, 1);
  const afterMove = value(t, CHAT);
  assert.equal(findByIdsCalls, initCalls + 2, "sub-chat move must recompute #opened once");
  assert.equal(afterMove.opened.find((x: J) => x.session === "sub-1")?.station, st2);

  // 4) Language change MUST invalidate `#opened` so localized archived notes update.
  const prevLang = currentLang();
  setLanguage("en");
  try {
    t.store.invalidate(CHAT);
    await t.read(u, 1);
    const afterLang = value(t, CHAT);
    assert.equal(findByIdsCalls, initCalls + 3, "language change must recompute #opened once");
    assert.equal(afterLang.opened.find((x: J) => x.session === "sub-20")?.note, words("core-views.search.archived"));
  } finally {
    setLanguage(prevLang);
  }
});

test("chat_opened_ignores_link_flaps_and_skips_findByIds_on_subchat_runtime_state_updates", async () => {
  const { t, u, now } = await listed(["a", "b"], 5);
  const st = "ws/a";
  const st2 = "ws/b";
  const msgEntry = (seq: number, text: string, at: number): J => ({
    n: seq,
    thread: 7,
    ts: `9.${seq}`,
    kind: "message",
    authorKind: "agent",
    author: "parent-0",
    text,
    at: Math.trunc(at),
  });

  const opened: J[] = [];
  const subRows: J[] = [];
  const archivedSubs: J[] = [];
  for (let i = 0; i < 60; i++) {
    const sess = `sub-${i}`;
    opened.push({ station: "a", session: sess, title: `子会话 ${i}`, led: true });
    if (i < 19) {
      subRows.push({
        id: sess,
        session: sess,
        thread: 200 + i,
        title: `活跃子会话 ${i}`,
        lastActiveAt: Math.trunc(now) - i * 1000,
        mine: true,
        opener: { station: "a", session: "parent-0", led: true },
        agents: [agent(sess, false)],
      });
    } else if (i >= 20) {
      archivedSubs.push({
        id: sess,
        session: sess,
        thread: 200 + i,
        title: `归档子会话 ${i}`,
        lastActiveAt: Math.trunc(now) - i * 1000,
        mine: true,
        archived: { at: Math.trunc(now) - i * 1000 },
        opener: { station: "a", session: "parent-0", led: true },
      });
    }
    // i === 19 intentionally has no row (unfound, rank 3)
  }
  const parentRow = (): J => ({
    id: "parent-0",
    session: "parent-0",
    thread: 7,
    title: "主控会话",
    lastActiveAt: Math.trunc(now),
    mine: true,
    opened,
    agents: [agent("parent-0", true)],
  });
  const parentThread: J = {
    id: 7,
    surface: "ember",
    channel: "EMBER",
    channelName: null,
    threadTs: "7.0",
    title: "主控会话",
    home: "parent-0",
    createdAt: Math.trunc(now) - 10,
    creator: null,
    sessions: [{ key: "parent-0", thread: 7, surface: "ember", role: "primary", addedAt: Math.trunc(now) - 10 }],
    last: 1,
    lastMessage: msgEntry(1, "第一句", now),
    read: 0,
    unread: 0,
    people: [],
    firstText: null,
  };

  let findByIdsCalls = 0;
  const origFindByIds = t.data.chatFindByIds.bind(t.data);
  t.data.chatFindByIds = ((targets: J, opts?: J) => {
    findByIdsCalls++;
    return origFindByIds(targets, opts);
  }) as typeof t.data.chatFindByIds;

  const CHAT = { topic: "chat", station: st, thread: 7, session: null };
  t.set(sessions(st), [agent("parent-0", true)]);
  t.set(rows(st), [parentRow(), ...subRows]);
  t.set({ topic: "archivedRows", station: st }, archivedSubs);
  t.set(threads(st), [parentThread]);
  t.subscribe(1, CHAT);
  t.set({ topic: "thread", station: st, thread: 7 }, {
    first: 1,
    last: 1,
    entries: [msgEntry(1, "第一句", now)],
    thread: parentThread,
  });
  await t.read(u, 1);
  const firstView = value(t, CHAT);
  assert.ok(firstView, "chat view must hydrate");
  assert.equal(firstView.opened.length, 60);
  const initCalls = findByIdsCalls;
  const firstUnfound = firstView.opened.find((x: J) => x.session === "sub-19");
  const firstArchived = firstView.opened.find((x: J) => x.session === "sub-20");
  const firstUntouchedActive = firstView.opened.find((x: J) => x.session === "sub-1");
  assert.ok(firstUnfound && firstArchived && firstUntouchedActive);

  // 1) Station link flaps (offline <-> connecting <-> online) must NOT invalidate `#opened`.
  let fakeNow = 2000;
  spentClock(() => (fakeNow += 5));
  const spentBeforeFlap = spent["chat.opened"] ?? 0;
  try {
    for (const state of ["offline", "connecting", "online", "offline", "online"]) {
      t.set({ topic: "link", station: st2 }, { state });
      t.set({ topic: "link", station: st }, { state });
      await t.read(u, 0);
    }
    const afterFlap = value(t, CHAT);
    assert.equal(findByIdsCalls, initCalls, "station link flaps must not re-run chatFindByIds");
    assert.equal(spent["chat.opened"] ?? 0, spentBeforeFlap, "station link flaps must not recompute #opened");
    assert.equal(afterFlap.opened, firstView.opened, "station link flaps preserve exact opened array reference");
  } finally {
    spentClock(() => 0);
  }

  // 2) Active sub-chat runtime state updates (process/last/lastActiveAt, without changing title/ord/session/archived)
  //    must NOT re-run Stage 1 (`chatFindByIds` = 0 extra calls), must promote rank accurately, and must preserve exact
  //    item object references for untouched active, unfound, and archived entries.
  for (let tick = 1; tick <= 10; tick++) {
    subRows[0] = {
      ...subRows[0],
      lastActiveAt: Math.trunc(now) + tick * 1000,
      last: { seq: tick, text: `工具调用 ${tick}` },
      agents: [agent("sub-0", true)],
    };
    t.data.putChat(st, subRows[0]);
    await t.read(u, 1);
  }
  const afterStateTick = value(t, CHAT);
  assert.equal(findByIdsCalls, initCalls, "sub-chat runtime state updates must skip Stage 1 chatFindByIds");
  assert.equal(afterStateTick.opened[0].session, "sub-0", "running sub-chat must promote ahead of idle/archived sub-chats");
  assert.equal(afterStateTick.opened[0].mark, "run", "running sub-chat must show run mark");
  assert.equal(afterStateTick.opened.find((x: J) => x.session === "sub-1"), firstUntouchedActive, "untouched active sub-chat preserves exact item reference");
  assert.equal(afterStateTick.opened.find((x: J) => x.session === "sub-19"), firstUnfound, "unfound sub-chat preserves exact item reference");
  assert.equal(afterStateTick.opened.find((x: J) => x.session === "sub-20"), firstArchived, "archived sub-chat preserves exact item reference");

  // 3) Archiving a previously active sub-chat MUST invalidate Stage 1 and move it into the archived section.
  t.set(rows(st), [parentRow(), ...subRows.filter((r) => r.id !== "sub-2")]);
  t.set({ topic: "archivedRows", station: st }, [{ ...subRows[2], archived: { at: Math.trunc(now) + 20_000 } }, ...archivedSubs]);
  await t.read(u, 1);
  const afterArchive = value(t, CHAT);
  assert.equal(findByIdsCalls, initCalls + 1, "archiving a sub-chat must invalidate Stage 1 once");
  assert.equal(afterArchive.opened.find((x: J) => x.session === "sub-2")?.archived, true);
});

test("led_subchat_and_filtered_window_writes_do_not_invalidate_unrelated_chat_lists", async () => {
  const ids = ["a", "b"];
  const { t, u, now } = await listed(ids, 20);
  const WATCHING = { topic: "chats", scope: "ws", watching: true };
  const HIDDEN = { topic: "chats", scope: "ws", hidden: true };
  t.window(WATCHING, 30);
  t.window(HIDDEN, 30);
  t.subscribe(2, WATCHING);
  t.subscribe(3, HIDDEN);
  await t.read(u, 1);

  const runs = statements(t, ids.map((id) => `ws/${id}`));
  const baseA = Array.from({ length: 20 }, (_, i) => row("ws/a", i, now - (i * ids.length) * 60_000));
  // 1) Inserting and updating a led sub-chat must run 0 window/counts queries on all three lists.
  const ledRow: J = {
    id: "led-1",
    session: "led-1",
    thread: 901,
    title: "子会话 1",
    agents: [agent("led-1", true)],
    opener: { session: "a-0", led: true },
    last: null,
    unread: false,
    mine: false,
    lastActiveAt: Math.trunc(now + 1000),
    connect: null,
    origin: null,
  };
  t.set(rows("ws/a"), [...baseA, ledRow]);
  await t.read(u, 1);
  t.set(rows("ws/a"), [...baseA, { ...ledRow, title: "子会话 1 改", lastActiveAt: Math.trunc(now + 2000) }]);
  await t.read(u, 1);
  assert.deepEqual([...runs], [], "led sub-chat writes must not re-run window or counts queries");

  // 2) Updating an ordinary (non-watched, non-hidden) chat must NOT run windowWatched/countsWatched or windowHidden/countsHidden.
  const touched = [...baseA];
  touched[0] = { ...touched[0], title: "普通更新", lastActiveAt: Math.trunc(now + 3000) };
  t.set(rows("ws/a"), [...touched, ledRow]);
  await t.read(u, 1);
  for (const k of runs.keys()) {
    assert.ok(!k.startsWith("$chat-window-watched") && !k.startsWith("$chat-counts-watched"), `ordinary chat must not run ${k}`);
    assert.ok(!k.startsWith("$chat-window-hidden") && !k.startsWith("$chat-counts-hidden"), `ordinary chat must not run ${k}`);
  }
  runs.clear();

  // 3) Adding a watch uses windowWatched/countsWatched and populates WATCHING; marking hidden uses windowHidden/countsHidden.
  const watchedRow = {
    ...touched[1],
    agents: [{ ...agent("a-1", false), watch: { names: ["ci-watch"] } }],
    lastActiveAt: Math.trunc(now + 4000),
  };
  const hiddenRow = { ...touched[2], hidden: true, lastActiveAt: Math.trunc(now + 5000) };
  touched[1] = watchedRow;
  touched[2] = hiddenRow;
  t.set(rows("ws/a"), [...touched, ledRow]);
  await t.read(u, 1);
  assert.equal(value(t, WATCHING).days.flatMap((d: J) => d.items).length, 1);
  assert.equal(value(t, HIDDEN).days.flatMap((d: J) => d.items).length, 1);
  assert.ok([...runs.keys()].some((k) => k.startsWith("$chat-window-watched")), `watching list must read via windowWatched: ${JSON.stringify([...runs.keys()])}`);
  assert.ok([...runs.keys()].some((k) => k.startsWith("$chat-window-hidden")), `hidden list must read via windowHidden: ${JSON.stringify([...runs.keys()])}`);
});

test("verified_cache_hot_hit_skips_kept_get_and_persists_once_per_store", () => {
  const priv = new Uint8Array(32).fill(7);
  const pub = ed25519.getPublicKey(priv);
  const msg = new TextEncoder().encode("verified-hot-hit-test");
  const sig = ed25519.sign(msg, priv);
  forgetVerifiedHere();
  keepVerified(null);
  try {
    assert.equal(ed25519Ok(sig, msg, pub), true);
    let gets1 = 0;
    let puts1 = 0;
    const map1 = new Map<string, boolean>();
    keepVerified({
      get(k) { gets1++; return map1.get(k); },
      put(k, v) { puts1++; map1.set(k, v); },
    });
    assert.equal(ed25519Ok(sig, msg, pub), true);
    assert.equal(gets1, 1);
    assert.equal(puts1, 1);
    for (let i = 0; i < 20; i++) assert.equal(ed25519Ok(sig, msg, pub), true);
    assert.equal(gets1, 1, "hot in-memory hits must not call kept.get again");
    assert.equal(puts1, 1);
    let gets2 = 0;
    let puts2 = 0;
    const map2 = new Map<string, boolean>();
    keepVerified({
      get(k) { gets2++; return map2.get(k); },
      put(k, v) { puts2++; map2.set(k, v); },
    });
    assert.equal(ed25519Ok(sig, msg, pub), true);
    assert.equal(ed25519Ok(sig, msg, pub), true);
    assert.equal(gets2, 1, "new backing store is checked once then skipped on hot hits");
    assert.equal(puts2, 1);
  } finally {
    keepVerified(null);
    forgetVerifiedHere();
  }
});

test("verified_kept_table_is_bounded_and_a_table_read_over_it_is_cut_at_its_next_write", () => {
  // the device's table as `Data` keeps it (keys in the order first written), read over the bound
  const table: Record<string, boolean> = {};
  for (let i = 0; i < VERIFIED_KEPT_MOST + 2; i++) table[`k${i}`] = i % 2 === 0;
  const kept = boundedKept({ get: (k) => table[k], put: (k, ok) => void (ok === undefined ? delete table[k] : (table[k] = ok)), keys: () => Object.keys(table) });
  assert.equal(kept.get("k0"), true, "read whole until written");
  forgetVerifiedHere();
  keepVerified(kept);
  try {
    const priv = new Uint8Array(32).fill(9);
    const msg = new TextEncoder().encode("verified-bounded-test");
    assert.equal(ed25519Ok(ed25519.sign(msg, priv), msg, ed25519.getPublicKey(priv)), true);
    const keys = Object.keys(table);
    assert.equal(keys.length, VERIFIED_KEPT_MOST, "cut to the bound as one more is written");
    assert.equal(keys[0], "k3", "the oldest written let go first");
    assert.equal(table[keys[keys.length - 1]], true, "the new verdict last");
  } finally {
    keepVerified(null);
    forgetVerifiedHere();
  }
});

test("drawn_skips_markdown_store_after_lru_eviction_for_current_trees_but_refreshes_provisional_trees", async () => {
  const t = setup();
  const u = ui();
  const st = "ws/a";
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a"], t.nowS()));
  t.set(link(st), { state: "online" });
  t.set(overview(st), { id: "a", name: "S1", connects: [], slackUsers: [] });
  t.set(sessions(st), [agent("a1", false)]);
  t.set({ topic: "prefs" }, { lang: "zh" });

  const currentText = "**Current** message kept in drawnMade";
  const provisionalText = "**Provisional** message awaiting background refresh";
  const oldKey = olderMdKeys(mdKey(provisionalText))[0]!;
  const provStore = t.data.mdStore(st, "t:7")!;
  provStore.put(oldKey, JSON.stringify(markdown("older reading")));
  t.data.flushMd();
  t.data.onOldMd = () => {};

  const m1: J = {
    n: 1, thread: 7, ts: "1.000001", kind: "message", authorKind: "agent", author: "a1", authorName: null,
    text: currentText, attachments: [], quotes: [], declared: null, at: Math.trunc(now),
  };
  const m2: J = {
    n: 2, thread: 7, ts: "1.000002", kind: "message", authorKind: "agent", author: "a1", authorName: null,
    text: provisionalText, attachments: [], quotes: [], declared: null, at: Math.trunc(now + 1000),
  };
  const th: J = {
    id: 7, surface: "ember", channel: "EMBER", channelName: null, threadTs: "7.0", title: "Chat",
    home: "a1", createdAt: Math.trunc(now - 10), creator: null,
    sessions: [{ key: "a1", thread: 7, surface: "ember", role: "primary", addedAt: Math.trunc(now - 10) }],
    last: 2, lastMessage: m2, read: 0, unread: 0, people: [], firstText: null,
  };
  const CHAT = { topic: "chat", station: st, thread: 7, session: null };
  t.set(rows(st), [row(st, 6, now)]);
  t.set(threads(st), [th]);
  t.subscribe(1, CHAT);
  t.set({ topic: "thread", station: st, thread: 7 }, { first: 1, last: 2, entries: [m1, m2], thread: th });
  await t.read(u, 1);
  assert.equal(u.value.messages.length, 2, "chat must render both initial messages");
  t.data.flushMd();

  // Evict in-memory markdown LRU as happens when a large execution history is opened.
  forgetMarkdownHere();
  const origMdStore = t.data.mdStore.bind(t.data);
  const preloaded: string[] = [];
  const readKeys: string[] = [];
  t.data.mdStore = ((station: string, of: string) => {
    const s = origMdStore(station, of);
    if (!s) return s;
    return {
      ...s,
      preload: s.preload ? (keys: readonly string[]) => { preloaded.push(...keys); return s.preload!(keys); } : undefined,
      get: (k: string) => { readKeys.push(k); return s.get(k); },
    };
  }) as typeof t.data.mdStore;

  // Trigger chat redraw with an unrelated new message m3: m1 (current tree) must NOT be preloaded or re-read from md_kept.
  const m3: J = {
    n: 3, thread: 7, ts: "1.000003", kind: "message", authorKind: "agent", author: "a1", authorName: null,
    text: "third", attachments: [], quotes: [], declared: null, at: Math.trunc(now + 2000),
  };
  t.set({ topic: "thread", station: st, thread: 7 }, { first: 1, last: 3, entries: [m1, m2, m3], thread: { ...th, last: 3, lastMessage: m3 } });
  await t.read(u, 1);
  assert.equal(u.value.messages.length, 3);
  assert.equal(preloaded.includes(mdKey(currentText)), false, "already-drawn current markdown must not be preloaded after LRU eviction");
  assert.equal(readKeys.includes(mdKey(currentText)), false, "already-drawn current markdown must not re-read md_kept after LRU eviction");

  // Refreshing the provisional entry must still update m2's rendered markdown tree.
  const beforeProvMd = JSON.stringify(u.value.messages[1].md);
  assert.equal(beforeProvMd, JSON.stringify(markdown("older reading")));
  refreshMarkdown(provisionalText, origMdStore(st, "t:7")!, oldKey);
  t.data.mdChanged(st, "t:7");
  await t.read(u, 1);
  const afterProvMd = JSON.stringify(u.value.messages[1].md);
  assert.notEqual(afterProvMd, beforeProvMd, "provisional older-reading message must refresh once current tree is ready");
  assert.equal(afterProvMd, JSON.stringify(markdown(provisionalText)));
});

test("archive_search_scans_only_changed_station_resolves_remote_message_hits_and_ignores_unrelated_link_flaps", async () => {
  const ids = ["a", "b", "c"];
  const { t, u, now } = await listed(ids, 4);
  const archivedOf = (st: string, id: string, thread: number, title: string, lastText: string, at: number): J => ({
    id,
    session: id,
    thread,
    title,
    agents: [agent(id, false)],
    last: { seq: 1, text: lastText },
    unread: false,
    mine: false,
    lastActiveAt: Math.trunc(at),
    archived: { at: Math.trunc(at), by: "lin@example.com" },
    connect: null,
    origin: null,
  });

  const baseA = [
    archivedOf("ws/a", "a-1", 101, "WARP render backoff", "fixed drop spiral", now - 10_000),
    archivedOf("ws/a", "a-2", 102, "Unrelated title", "ordinary summary", now - 20_000),
    archivedOf("ws/a", "a-3", 103, "性能排查报告", "完成", now - 30_000),
    archivedOf("ws/a", "a-4", 104, "100%_test coverage", "ok", now - 40_000),
    archivedOf("ws/a", "a-5", 105, "100Xtest false wildcard", "ok", now - 50_000),
    archivedOf("ws/a", "a-6", 106, "Café latency notes", "done", now - 60_000),
    archivedOf("ws/a", "a-8", 108, "Generic log", "Recovered from WARP queue stall", now - 22_000),
    archivedOf("ws/a", "a-9", 109, "Daily notes", "完成性能排查闭环", now - 32_000),
  ];
  const baseB = [
    archivedOf("ws/b", "b-1", 201, "Another warp chat", "checked", now - 15_000),
    archivedOf("ws/b", "b-2", 202, "Remote thread match", "no keyword in title or last", now - 25_000),
  ];
  const baseC = [
    archivedOf("ws/c", "c-1", 301, "Cold archive", "nothing here", now - 35_000),
  ];
  t.set({ topic: "archivedRows", station: "ws/a" }, baseA);
  t.set({ topic: "archivedRows", station: "ws/b" }, baseB);
  t.set({ topic: "archivedRows", station: "ws/c" }, baseC);

  const ARCH = { topic: "archive", scope: "ws", q: "warp", limit: 2 };
  t.subscribe(10, ARCH);
  await t.read(u, 10);
  t.set({ topic: "stationSearch", station: "ws/a", q: "warp", kind: "chat,message", limit: 200, archived: true }, {
    groups: [{ kind: "message", hits: [{ archived: true, chat: "a-2", text: "Earlier message mentioned warp timeout" }] }],
  });
  t.set({ topic: "stationSearch", station: "ws/b", q: "warp", kind: "chat,message", limit: 200, archived: true }, {
    groups: [{ kind: "message", hits: [{ archived: true, thread: 202, text: "Thread message about warp fallback" }] }],
  });
  t.set({ topic: "stationSearch", station: "ws/c", q: "warp", kind: "chat,message", limit: 200, archived: true }, { groups: [] });
  await t.read(u, 10);
  const initial = value(t, ARCH);
  assert.equal(initial.total, 5, "matches local title + last.text-only + remote chat id + remote thread hits");
  assert.equal(initial.more, true, "limit 2 < total 5 sets more=true");
  assert.deepEqual(initial.days.flatMap((d: J) => d.items).map((x: J) => x.id), ["a-1", "b-1"]);

  // Expanding limit shows the last.text-only hit (via json LIKE) and remote hits (with excerpts).
  const ARCH_ALL = { topic: "archive", scope: "ws", q: "warp", limit: 10 };
  t.subscribe(11, ARCH_ALL);
  await t.read(u, 11);
  const allItems = value(t, ARCH_ALL).days.flatMap((d: J) => d.items);
  assert.deepEqual(allItems.map((x: J) => x.id), ["a-1", "b-1", "a-2", "a-8", "b-2"]);
  assert.ok(allItems.find((x: J) => x.id === "a-2").last.includes("warp timeout"));
  assert.ok(allItems.find((x: J) => x.id === "b-2").last.includes("warp fallback"));

  // Updating ws/a's archive during pagination must re-query ONLY ws/a (0 SQL runs for ws/b or ws/c).
  const runs = statements(t, ["ws/a", "ws/b", "ws/c"]);
  t.set({ topic: "archivedRows", station: "ws/a" }, [
    archivedOf("ws/a", "a-7", 107, "Fresh warp hit", "new page", now - 5_000),
    ...baseA,
  ]);
  await t.read(u, 11);
  assert.deepEqual(
    [...runs.keys()].filter((k) => k.startsWith("$chat-station-archived-")),
    // (and what its filter offers, counted again of that station alone: an archived row came)
    ["$chat-station-archived-search ws/a", "$chat-station-archived-projects ws/a"],
    "single-station archive pagination must scan ONLY the changed station",
  );
  assert.equal(value(t, ARCH_ALL).total, 6);
  runs.clear();

  // Unrelated link updates (catching, way, ping) must NOT recompute archive or touch SQLite.
  const beforeRef = value(t, ARCH_ALL);
  t.set(link("ws/b"), { state: "online", catching: true, way: "relay", ping: 42 });
  t.set(link("ws/c"), { state: "online", catching: false, way: "direct", ping: 7 });
  await t.read(u, 1);
  assert.equal(value(t, ARCH_ALL), beforeRef, "unrelated link transitions must not invalidate archive");
  assert.deepEqual([...runs], []);

  // archiveReading and archiveFailed on link MUST still propagate.
  t.set(link("ws/b"), { state: "online", archiveReading: true, archiveFailed: "timeout" });
  await t.read(u, 11);
  assert.equal(value(t, ARCH_ALL).wait.reading, true);
  assert.equal(value(t, ARCH_ALL).errors.length, 1);

  // Verify CJK (title + last.text-only), LIKE wildcard escaping (`%`, `_`), accented fallback (`Café`), and >256-char word safety.
  let subId = 20;
  for (const [q, expected] of [
    ["性能排查", ["a-3", "a-9"]],
    ["100%_test", ["a-4"]],
    ["café", ["a-6"]],
    ["长".repeat(300), []],
  ] as const) {
    subId++;
    const topic = { topic: "archive", scope: "ws", q, limit: 10 };
    t.subscribe(subId, topic);
    await t.read(u, subId);
    for (const s of ["ws/a", "ws/b", "ws/c"]) {
      t.set({ topic: "stationSearch", station: s, q, kind: "chat,message", limit: 200, archived: true }, { groups: [] });
    }
    await t.read(u, subId);
    assert.deepEqual(value(t, topic).days.flatMap((d: J) => d.items).map((x: J) => x.id), expected, `query=${q}`);
  }
});

test("entry_person upgrades in place to covering index and saidMine/outlineRows read only bounded batches", async () => {
  const t = setup({ all: true });
  const u = ui();
  const st = "ws/st";
  t.set(workspace(), workspaceOf(["st"], t.nowS()));
  t.set(link(st), { state: "online" });
  const at = Date.UTC(2026, 0, 5, 9, 30);
  const pad = "长文本填充内容".repeat(400);
  const entries: [number, J][] = [];
  let n = 0;
  // 150 person messages (100 viewer "Me@x.com" with duplicates/blanks, 50 teammate "b@x.com") + 150 agent replies
  for (let i = 1; i <= 150; i++) {
    const isViewer = i % 3 !== 0;
    const text = !isViewer
      ? `teammate ${i} ${pad}`
      : i % 15 === 0
        ? "   "
        : i % 10 === 2 || i % 10 === 3
          ? `dup-run-${Math.floor(i / 10)}`
          : `viewer-msg-${i} ${pad}`;
    entries.push([++n, { thread: 9, n, kind: "message", ts: `${n}.0`, authorKind: "person", author: isViewer ? "Me@x.com" : "b@x.com", authorName: null, text, at: at + n * 60_000 }]);
    entries.push([++n, { thread: 9, n, kind: "message", ts: `${n}.0`, authorKind: "agent", author: "k1", authorName: null, text: `reply ${i} ${pad}`, at: at + n * 60_000 }]);
  }
  // Edit one recent viewer message
  const editedTarget = 295; // odd seq -> person message
  entries.push([++n, { thread: 9, n, kind: "edit", target: editedTarget, ts: `${n}.0`, authorKind: "person", author: "Me@x.com", text: "edited-recent-viewer-msg", at: at + n * 60_000 }]);
  t.data.putItems("entry", st, "9", entries);
  t.subscribe(1, { topic: "chatOutline", station: st, thread: 9 });
  await t.read(u, 1);
  assert.equal(u.value.count, 150);

  // 1) Simulate legacy 3-column entry_person index and verify ensureSaid upgrades in place without re-backfilling said.
  const db = t.data.of(st) as J;
  db.sql.exec("DROP INDEX entry_person; CREATE INDEX entry_person ON entry (station, thread, n) WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person'");
  const saidCountBefore = Number(db.sql.all("SELECT count(*) FROM said")[0][0]);
  ensureSaid(db.sql);
  const idxSql = String(db.sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0][0]);
  assert.ok(idxSql.includes("$.at") && idxSql.includes("$.author") && idxSql.includes("$.authorKind"), `upgraded DDL: ${idxSql}`);
  assert.equal(Number(db.sql.all("SELECT count(*) FROM said")[0][0]), saidCountBefore);
  // Second ensureSaid must be a zero-write fast path.
  let writes = 0;
  const origExec = db.sql.exec.bind(db.sql);
  db.sql.exec = (q: string) => { writes++; return origExec(q); };
  ensureSaid(db.sql);
  db.sql.exec = origExec;
  assert.equal(writes, 0, "steady-state ensureSaid performs zero writes");

  // 2) outlineRows for 5 seqs reads only those 5 entries (+ matching edits), never all 150 person entries.
  const rowsBefore = work.logRows;
  const reqSeqs = [1, 3, 5, editedTarget, 299];
  const res = t.views.outlineRows(st, 9, reqSeqs);
  const rowsReadOutline = work.logRows - rowsBefore;
  assert.equal(res.rows.length, 5);
  assert.equal(res.rows.find((r: J) => r.seq === editedTarget).words, "edited-recent-viewer-msg");
  assert.ok(rowsReadOutline <= 7, `outlineRows should read only requested seqs + edits, read ${rowsReadOutline}`);

  // 3) saidMine matches full-scan reference oracle across pagination pages and reads bounded batches.
  const refSaidMine = (before: number | null) => {
    const allMerged = merge([...t.data.logRange("entry", st, "9", 1, n).values()]).filter((m: J) => m.authorKind === "person");
    const items: J[] = [];
    for (const m of allMerged) {
      const seq = m.seq as number;
      if (before !== null && seq >= before) continue;
      if (m.author !== "Me@x.com") continue;
      const text = String(m.text ?? "");
      if (text.trim() === "") continue;
      if (items.length > 0 && items[items.length - 1].text === text) items[items.length - 1] = { seq, text };
      else items.push({ seq, text });
    }
    const shown = items.slice(Math.max(0, items.length - 20));
    return { seqs: shown.map((x) => x.seq), texts: shown.map((x) => x.text), first: shown.length === items.length };
  };
  let before: number | null = null;
  for (let page = 0; page < 10; page++) {
    const sm = t.views.saidMine(st, 9, before, n);
    const ref = refSaidMine(before);
    assert.deepEqual(sm.items.map((x: J) => x.seq), ref.seqs, `page ${page} seqs`);
    assert.deepEqual(sm.items.map((x: J) => x.text), ref.texts, `page ${page} texts`);
    assert.equal(sm.first, ref.first, `page ${page} first`);
    if (sm.first || sm.items.length === 0) break;
    before = sm.items[0].seq;
  }
});

test("chats_mine_isolation_group_latest_streaming_and_quiet_settle_skip_redundant_sql", async () => {
  const ids = ["a", "b"];
  const t = setup();
  const u = ui();
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(ids, t.nowS()));
  const baseA = Array.from({ length: 20 }, (_, i) => ({
    ...row("ws/a", i, now - (i * ids.length) * 60_000),
    mine: i < 10,
    project: i % 2 === 0 ? "alpha" : "beta",
  }));
  const baseB = Array.from({ length: 20 }, (_, i) => ({
    ...row("ws/b", i, now - (i * ids.length + 1) * 60_000),
    mine: i < 10,
    project: i % 2 === 0 ? "alpha" : "beta",
  }));
  for (const id of ids) {
    t.store.watch(link(`ws/${id}`), () => {});
    t.set(link(`ws/${id}`), { state: "online" });
  }
  t.set(rows("ws/a"), baseA);
  t.set(rows("ws/b"), baseB);
  const MINE = { topic: "chats", scope: "ws", mine: true, groupBy: "project" as const };
  t.window(MINE, 30);
  t.subscribe(2, MINE);
  await t.read(u, 1);

  const runs = statements(t, ids.map((id) => `ws/${id}`));
  runs.clear();

  // 1) Updating a non-mine chat must run ZERO SQL for a mine=true grouped list.
  const listedBefore = work.listed;
  const nonMineEdit = [...baseA];
  nonMineEdit[12] = { ...nonMineEdit[12], lastActiveAt: Math.trunc(now + 2000), title: "teammate update" };
  t.data.putChat("ws/a", nonMineEdit[12]);
  await t.read(u, 0);
  const countOf = (prefix: string) => [...runs.entries()].filter(([k]) => k.startsWith(prefix)).reduce((s, [, n]) => s + n, 0);
  assert.equal(work.listed, listedBefore, "non-mine edit must make 0 rows on mine=true list");
  assert.equal(countOf("$chat-group-summary"), 0, "non-mine edit must not re-run groupSummary");
  assert.equal(countOf("$chat-group-latest"), 0, "non-mine edit must not re-run groupLatest");
  assert.equal(countOf("$chat-counts"), 0, "non-mine edit must not re-run counts");

  // 2) Streaming lastActiveAt tick on a mine=true chat must run ZERO groupSummary SQL (only groupLatest) and update latestActiveAt.
  let listRevReads = 0;
  const db = t.data.of("ws/a") as J;
  const origAll = db.sql.all.bind(db.sql);
  db.sql.all = (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM list WHERE")) listRevReads++;
    return origAll(sql, params);
  };
  try {
    const nextAt = Math.trunc(now + 90_000);
    t.data.putChat("ws/a", { ...baseA[0], lastActiveAt: nextAt });
    await t.read(u, 1);
    assert.equal(countOf("$chat-group-summary"), 0, "streaming lastActiveAt tick must run 0 groupSummary SQL");
    assert.equal(countOf("$chat-group-latest"), 0, "streaming monotonic lastActiveAt tick updates groupLatest in RAM with 0 SQL");
    assert.equal(countOf("$chat-window"), 0, "streaming monotonic lastActiveAt tick updates window in RAM with 0 SQL");
    assert.equal(listRevReads, 0, "quiet local.settle must run 0 SELECT rev FROM list queries");
    const v = value(t, MINE);
    const alpha = v.groups.find((g: J) => g.key === "project:alpha");
    assert.ok(alpha, "alpha group present");
    assert.equal(alpha.latestActiveAt, nextAt, "alpha group latestActiveAt reflects streamed timestamp");
  } finally {
    db.sql.all = origAll;
  }
});

test("opened_append_growth_queries_only_new_pair_reuses_items_and_skips_output_conform", async () => {
  const t = setup();
  const u = ui();
  const st = "ws/a";
  const now = t.host.nowMs();
  t.set(workspace(), workspaceOf(["a"], t.nowS()));
  t.set(link(st), { state: "online" });
  t.set(overview(st), { station: "a", counts: { running: 1 } });

  const openedList: J[] = [];
  const subRows: J[] = [];
  const archivedSubs: J[] = [];
  for (let i = 0; i < 60; i++) {
    const sid = `sub-${i}`;
    openedList.push({ station: "a", session: sid, title: `子会话 ${i}`, led: true });
    if (i < 15) {
      subRows.push({
        id: sid, session: sid, thread: 200 + i, title: `活跃 ${i}`,
        agents: [agent(sid, i === 0)], last: { seq: 1, text: "hi" },
        unread: false, mine: true, lastActiveAt: Math.trunc(now) - i * 1000, connect: null, origin: null,
      });
    } else if (i >= 20) {
      archivedSubs.push({
        id: sid, session: sid, thread: 200 + i, title: `归档 ${i}`,
        agents: [agent(sid, false)], last: null, unread: false, mine: true,
        lastActiveAt: Math.trunc(now) - i * 1000, archived: { at: Math.trunc(now) - i * 1000 },
        connect: null, origin: null,
      });
    }
  }
  const parentRow = (list: J[]): J => ({
    id: "parent-grow", session: "parent-grow", thread: 9, title: "增长父会话",
    agents: [agent("parent-grow", true)], last: { seq: 1, text: "go" },
    unread: false, mine: true, lastActiveAt: Math.trunc(now), connect: null, origin: null, opened: list,
  });
  const entry1: J = {
    seq: 1, thread: 9, ts: "9.000001", kind: "message", authorKind: "agent",
    author: "parent-grow", authorName: null, text: "开始",
    attachments: [], quotes: [], declared: null, createdAt: Math.trunc(now), editedAt: null,
  };
  const parentThread: J = {
    id: 9, surface: "ember", channel: "EMBER", channelName: null, threadTs: "9.0",
    title: "增长父会话", home: "parent-grow", createdAt: Math.trunc(now) - 10, creator: null,
    sessions: [{ key: "parent-grow", thread: 9, surface: "ember", role: "primary", addedAt: Math.trunc(now) - 10 }],
    last: 1, lastMessage: entry1, read: 0, unread: 0, people: [], firstText: null,
  };
  const CHAT = { topic: "chat", station: st, thread: 9, session: null };
  t.set(sessions(st), [agent("parent-grow", true)]);
  t.set(rows(st), [parentRow(openedList), ...subRows]);
  t.set({ topic: "archivedRows", station: st }, archivedSubs);
  t.set(threads(st), [parentThread]);
  t.subscribe(1, CHAT);
  t.set({ topic: "thread", station: st, thread: 9 }, {
    first: 1, last: 1, entries: [entry1], thread: parentThread,
  });
  await t.read(u, 1);
  const firstView = value(t, CHAT);
  assert.equal(firstView.opened.length, 60);
  const prevBySession = new Map<string, J>(firstView.opened.map((x: J) => [x.session, x]));

  // Instrument SQLite namedMany pair count and output conform count during 60 -> 61 growth.
  const db = t.data.of(st) as J;
  const origAll = db.sql.all.bind(db.sql);
  const queriedPairCounts: number[] = [];
  db.sql.all = (sql: string, params?: unknown[]) => {
    if (sql.includes("AS req_id") && Array.isArray(params) && typeof params[0] === "string") {
      queriedPairCounts.push((JSON.parse(params[0]) as unknown[]).length);
    }
    return origAll(sql, params);
  };
  const conformedBefore = work.conformed;
  try {
    const newSub: J = {
      id: "sub-60", session: "sub-60", thread: 260, title: "新增 60",
      agents: [agent("sub-60", true)], last: { seq: 1, text: "new" },
      unread: false, mine: true, lastActiveAt: Math.trunc(now) + 5000, connect: null, origin: null,
    };
    const nextOpened = [...openedList, { station: "a", session: "sub-60", title: "子会话 60", led: true }];
    t.data.putChat(st, newSub);
    t.data.putChat(st, parentRow(nextOpened));
    await t.read(u, 1);
  } finally {
    db.sql.all = origAll;
  }
  const grownView = value(t, CHAT);
  assert.equal(grownView.opened.length, 61);
  assert.equal(grownView.opened.find((x: J) => x.session === "sub-60")?.title, "新增 60");
  // Every single one of the 60 unchanged items must preserve its exact object reference across growth.
  for (const [sid, prevObj] of prevBySession) {
    assert.equal(grownView.opened.find((x: J) => x.session === sid), prevObj, `unchanged ${sid} preserves object ref`);
  }
  assert.deepEqual(queriedPairCounts, [1], `60->61 growth must query SQLite namedMany for only 1 new pair, got ${JSON.stringify(queriedPairCounts)}`);
  // Pre-shaped OpenedChat items bypass output.ts item-level conformTy.
  const conformedDelta = work.conformed - conformedBefore;
  assert.ok(conformedDelta <= 5, `60->61 growth must not conform 61 OpenedChat items, got work.conformed delta=${conformedDelta}`);
});
