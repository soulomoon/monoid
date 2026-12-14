// The workspaces' marks (views/marks.ts) cost what changed (work.ts `workspaceMarks`, `marked`): a switch of
// workspace, or the pref it writes, makes no workspace's mark and no row's part again; a row that changed makes its
// own alone and its workspace's mark, and the other workspace's mark stays the same object. Counted, never timed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { parseTopic, topicKey, type Topic } from "../src/protocol.ts";
import { signal } from "../src/reactive.ts";
import { EVICT_AFTER_MS } from "../src/store.ts";
import { deepFreeze } from "../src/util.ts";
import { workspaceMetaOf } from "../src/views/marks.ts";
import { work, workSince } from "../src/work.ts";
import { link, prefs, rows, setup, ui } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

/// The marks as the app asks them (one topic whichever workspace is shown; asked as an app from before asked them, of
/// the one shown, the same topic).
const marksOf = (workspace: string): Topic => parseTopic({ topic: "workspaceMarks", workspace })!;

function row(id: string, thread: number, at: number): J {
  return { id, session: id, thread, title: `${id} 的标题`, agents: [{ key: id, connect: "c1", profile: "p1", runtime: "claude", model: "opus", effort: null, process: "cold", pending: 0, lastTurn: null }], last: null, unread: false, mine: true, lastActiveAt: at, connect: null, origin: null };
}
/// A chat waiting for the viewer (me@x.com) to choose, unread.
function waiting(id: string, thread: number, seq: number, at: number): J {
  const r = row(id, thread, at);
  const options = [{ label: "合", recommended: true }];
  const message = { seq, thread, ts: `9.${seq}`, authorKind: "agent", author: id, authorName: null, text: `${id} 要合吗？`, attachments: [], quotes: [], declared: null, createdAt: at, editedAt: null, options };
  r.decision = { seq, options, card: { type: "options", options, assignee: "me@x.com" }, message, before: [] };
  r.unread = true;
  return r;
}
/// A chat of the viewer's whose agent went wrong (`ended`: when), read or not.
function failed(id: string, thread: number, at: number, unread: boolean, ended = 1): J {
  const r = row(id, thread, at);
  r.agents[0].lastTurn = { kind: "message", outcome: "failed", detail: "auth: 401", startedAt: ended, endedAt: ended };
  r.unread = unread;
  return r;
}
/// A chat of the viewer's with something unread someone (`authorKind`) said last.
function unread(id: string, thread: number, at: number, authorKind: string): J {
  const r = row(id, thread, at);
  r.unread = true;
  r.last = { seq: thread * 10, authorKind };
  return r;
}

/// Two workspaces of one station each: `ws` (whose viewer is me@x.com) with cards waiting, a failure and unread, `wb`
/// with failures and unread; both asked for by the topic of the one shown.
async function twoWorkspaces(topic = marksOf("ws"), heard?: (workspace: string) => boolean) {
  const t = setup(heard === undefined ? {} : { env: () => ({ heard }) });
  const now = t.host.nowMs();
  const [a, b] = [ui(), ui()];
  t.subscribe(1, topic);
  await t.readAll([[a, 1]]);
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Home" }, { id: "wb", name: "Labs", emoji: "🧪" }] }]);
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  t.set({ topic: "workspace", workspace: "wb" }, { id: "wb", stations: [{ id: "lab", name: "lab", last_seen: null, version: null }] });
  t.set(prefs(), { workspace: "ws" });
  t.set(link("ws/st"), { state: "online" });
  t.set(link("wb/lab"), { state: "online" });
  const home = [waiting("k1", 1, 5, now - 1000), waiting("k2", 2, 6, now - 3000), failed("f1", 3, now - 2000, true), unread("u1", 4, now - 500, "agent"), unread("u2", 5, now - 4000, "person")];
  const labs = [failed("g1", 11, now - 1500, true), failed("g2", 12, now - 2500, false), unread("v1", 13, now - 700, "agent"), unread("v2", 14, now - 800, "person")];
  t.set(rows("ws/st"), home);
  t.set(rows("wb/lab"), labs);
  await t.readAll([[a, 1]]);
  return { t, a, b, home, labs, now };
}

test("a_workspaces_marks_are_put_together_of_each_workspaces_own", async () => {
  const { a } = await twoWorkspaces();
  const m = a.value;
  const items = (ws: string) => m.workspaces[ws].items.map((i: J) => [i.kind, i.session, i.seq ?? null]);
  // Most urgent first, the latest first within; failures and what waits read or not, the rest only unread.
  assert.deepEqual(items("ws"), [["alert", "f1", null], ["wait", "k1", 5], ["wait", "k2", 6], ["done", "u1", 40], ["done", "u2", 50]]);
  assert.deepEqual(items("wb"), [["alert", "g1", null], ["alert", "g2", null], ["done", "v1", 130], ["done", "v2", 140]]);
  assert.deepEqual([m.workspaces.ws.alert, m.workspaces.ws.wait, m.workspaces.ws.unread, m.workspaces.ws.badge, m.workspaces.ws.label], [1, 2, 2, 5, "1 个出错 · 2 个待你处理 · 2 个有新消息"]);
  assert.deepEqual([m.workspaces.wb.alert, m.workspaces.wb.wait, m.workspaces.wb.unread, m.workspaces.wb.badge], [2, undefined, 2, 4]);
  assert.deepEqual([m.workspaces.wb.workspaceName, m.workspaces.wb.workspaceEmoji, m.workspaces.wb.items[0].stationName], ["Labs", "🧪", "lab"]);
  // The badge is every workspace's; each one's `others` the workspaces' besides it, as shown while it is.
  assert.equal(m.badge, 9);
  assert.deepEqual([m.workspaces.ws.others, m.workspaces.ws.othersLabel], ["alert", "其他 workspace：2 个出错 · 2 个有新消息"]);
  assert.deepEqual([m.workspaces.wb.others, m.workspaces.wb.othersLabel], ["alert", "其他 workspace：1 个出错 · 2 个待你处理 · 2 个有新消息"]);
});

test("a_switch_of_workspace_asks_no_mark_again", async () => {
  // The marks were asked of the workspace shown: a switch asked another topic, its value whole (24.6 KB of the
  // real-size two, shaped again, 2.4 ms in Hermes before 大屏's list could be made), the same but which workspace's
  // others it said. One topic whichever is shown: the app holds it across a switch, and asks nothing.
  const { t, a } = await twoWorkspaces();
  assert.equal(topicKey(marksOf("wb")), topicKey(marksOf("ws")));
  const before = { ...work };
  t.set(prefs(), { workspace: "wb" });
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(before).workspaceMarks, workSince(before).marked, workSince(before).shapes], [0, 0, 0]);
  assert.equal(a.value.workspaces.wb.others, "alert");
});

test("writing_the_workspace_shown_makes_no_workspaces_mark_again", async () => {
  const { t, a } = await twoWorkspaces();
  const value = t.store.value(marksOf("ws")) as J;
  const before = { ...work };
  t.set(prefs(), { workspace: "wb" });
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(before).workspaceMarks, workSince(before).marked], [0, 0]);
  const after = t.store.value(marksOf("ws")) as J;
  assert.equal(after.ok.workspaces.ws, value.ok.workspaces.ws);
  assert.equal(after.ok.workspaces.wb, value.ok.workspaces.wb);
});

test("a_stations_link_coming_and_going_makes_no_workspaces_mark_again", async () => {
  const { t, a } = await twoWorkspaces();
  const value = t.store.value(marksOf("ws")) as J;
  const before = { ...work };
  // As a workspace switched to has its stations tried anew: offline, connecting from offline, online again.
  for (const state of [{ state: "offline" }, { state: "connecting", last: "offline" }, { state: "connecting" }, { state: "online" }]) {
    t.set(link("ws/st"), state);
    await t.readAll([[a, 1]]);
  }
  assert.deepEqual([workSince(before).workspaceMarks, workSince(before).marked], [0, 0]);
  const after = t.store.value(marksOf("ws")) as J;
  assert.equal(after.ok.workspaces.ws, value.ok.workspaces.ws);
  assert.equal(after.ok.workspaces.wb, value.ok.workspaces.wb);
  // (a station renamed is its mark's: made again)
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio 2", last_seen: null, version: null }] });
  await t.readAll([[a, 1]]);
  assert.equal(workSince(before).workspaceMarks, 1);
  assert.equal((t.store.value(marksOf("ws")) as J).ok.workspaces.ws.items[0].stationName, "studio 2");
});

test("a_row_that_changed_makes_its_own_part_again_and_no_other", async () => {
  const { t, a, home, now } = await twoWorkspaces();
  const value = t.store.value(marksOf("ws")) as J;
  const before = { ...work };
  // k2 looked at and not answered: still counted by the badge and in 待处理 (chat-stage.ts needsViewer), its row made again.
  const seen = { ...home[1], unread: false };
  t.set(rows("ws/st"), [home[0], seen, ...home.slice(2)]);
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(before).workspaceMarks, workSince(before).marked], [1, 1]);
  const after = t.store.value(marksOf("ws")) as J;
  assert.equal(after.ok.workspaces.wb, value.ok.workspaces.wb, "the other workspace's mark is the same object");
  assert.deepEqual(a.value.workspaces.ws.items.map((i: J) => i.session), ["f1", "k1", "k2", "u1", "u2"]);
  assert.deepEqual([a.value.workspaces.ws.wait, a.value.workspaces.ws.badge, a.value.badge], [2, 5, 9]);
  // A failure let go (a pref of its workspace's) makes no row again, and only its workspace's mark.
  const failure = a.value.workspaces.ws.items[0].failure;
  assert.equal(failure, "ws/st/f1@1");
  const kept = t.store.value(marksOf("ws")) as J;
  const letGo = { ...work };
  t.set(prefs(), { workspace: "ws", failsGone: { ws: [failure] } });
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(letGo).workspaceMarks, workSince(letGo).marked], [1, 0]);
  // (the other's mark not made again: what it says of the others, this one, is what is new of it)
  const wb = (t.store.value(marksOf("ws")) as J).ok.workspaces.wb;
  assert.equal(wb.items, kept.ok.workspaces.wb.items);
  assert.deepEqual([wb.others, wb.othersLabel], ["wait", "其他 workspace：2 个待你处理 · 2 个有新消息"]);
  assert.deepEqual([a.value.workspaces.ws.alert, a.value.workspaces.ws.items.map((i: J) => i.session)], [0, ["k1", "k2", "u1", "u2"]]);
  // A row of the other workspace: that one alone.
  const other = { ...work };
  t.set(rows("wb/lab"), [failed("g1", 11, now - 1500, true), failed("g2", 12, now - 2500, false, 2), unread("v1", 13, now - 700, "agent"), unread("v2", 14, now - 800, "person")]);
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(other).workspaceMarks, workSince(other).marked], [1, 1]);
});

test("what_the_badge_counts_changes_every_workspaces_mark_and_the_badge", async () => {
  const { t, a } = await twoWorkspaces();
  const before = { ...work };
  t.set(prefs(), { workspace: "ws", badgeKinds: { done: false } });
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(before).workspaceMarks, workSince(before).marked], [2, 0], "what a row says of itself is not what the badge counts");
  // (what the badge counts is the app icon's number alone: 待处理 lists every unread whatever it counts of them)
  assert.deepEqual(a.value.workspaces.ws.items.map((i: J) => i.session), ["f1", "k1", "k2", "u1", "u2"]);
  assert.deepEqual(a.value.workspaces.wb.items.map((i: J) => i.session), ["g1", "g2", "v1", "v2"]);
  assert.deepEqual([a.value.workspaces.ws.badge, a.value.workspaces.wb.badge, a.value.badge, a.value.badgeKinds.done], [4, 3, 7, false]);
});

test("the_badge_counting_no_cards_or_failures_keeps_every_one_in_its_attention_list", async () => {
  // What the badge counts is the app icon's number alone: turning off its cards and failures on the notifications page
  // took the person's cards out of 待处理 too (2026-12-09).
  const { t, a } = await twoWorkspaces();
  t.set(prefs(), { workspace: "ws", badgeKinds: { wait: false, failed: false } });
  await t.readAll([[a, 1]]);
  assert.deepEqual(a.value.workspaces.ws.items.map((i: J) => [i.kind, i.session]), [["alert", "f1"], ["wait", "k1"], ["wait", "k2"], ["done", "u1"], ["done", "u2"]]);
  assert.deepEqual(a.value.workspaces.wb.items.map((i: J) => i.kind).filter((k: string) => k === "alert").length, 2);
  // (a plain card's answers with it, for 待处理 to answer it in its row)
  assert.deepEqual(a.value.workspaces.ws.items.filter((i: J) => i.kind === "wait").map((i: J) => i.options), [["合"], ["合"]]);
  // (the badge counts only the unread, as it was asked)
  assert.deepEqual([a.value.workspaces.ws.badge, a.value.workspaces.ws.wait, a.value.workspaces.ws.alert], [2, 2, 1]);
});

test("a_mark_made_again_reads_of_the_database_only_the_row_that_changed", async () => {
  // Made again, a workspace's mark read the JSON of every row it counts to take each one kept (account.ts #byKey): 5.6
  // ms in Hermes for 123 rows, each time one of them changed (2026-11-11).
  const { t, a, home } = await twoWorkspaces();
  const list = ui();
  t.subscribe(3, { topic: "chats", scope: "ws" });
  await t.readAll([[a, 1], [list, 3]]);
  assert.equal(list.value.days.flatMap((d: J) => d.items).length, home.length);
  const before = { ...work };
  // k2 looked at: one marked row changed, as a station's event says it.
  t.data.putChat("ws/st", { ...home[1], unread: false, title: "看过了" });
  await t.readAll([[a, 1], [list, 3]]);
  const spent = workSince(before);
  assert.equal(spent.workspaceMarks, 1, "the mark made again");
  assert.ok(spent.rowJson <= 1, `rows whose JSON was read: ${spent.rowJson}`);
  assert.ok(list.value.days.flatMap((d: J) => d.items).some((i: J) => i.title === "看过了"));
});

test("workspaceMarks_summary_emits_empty_items_with_itemCount_and_itemTone", async () => {
  const { t, a } = await twoWorkspaces();
  const sum = ui();
  t.subscribe(9, parseTopic({ topic: "workspaceMarks", summary: true })!);
  await t.readAll([[sum, 9]]);
  for (const ws of ["ws", "wb"]) {
    const fullMark = a.value.workspaces[ws];
    const sumMark = sum.value.workspaces[ws];
    assert.deepEqual(sumMark.items, []);
    assert.equal(sumMark.itemCount, fullMark.items.length);
    assert.equal(sumMark.itemTone, "alert");
    assert.equal(fullMark.itemCount, undefined);
    assert.equal(fullMark.itemTone, undefined);
    assert.equal(sumMark.alert, fullMark.alert);
    assert.equal(sumMark.wait, fullMark.wait);
    assert.equal(sumMark.unread, fullMark.unread);
    assert.equal(sumMark.badge, fullMark.badge);
    assert.equal(sumMark.tone, fullMark.tone);
    assert.equal(sumMark.label, fullMark.label);
    assert.equal(sumMark.others, fullMark.others);
    assert.equal(sumMark.othersLabel, fullMark.othersLabel);
  }
  assert.equal(sum.value.badge, a.value.badge);
});

test("the shell and the open panel read a changed station's marked rows once together", async (ctx) => {
  const { t, a, home } = await twoWorkspaces();
  const sum = ui();
  const reads = ctx.mock.method(t.views, "markedOf");
  t.subscribe(9, parseTopic({ topic: "workspaceMarks", summary: true })!);
  await t.readAll([[sum, 9]]);
  assert.equal(reads.mock.callCount(), 0);
  t.set(rows("ws/st"), home.slice(1));
  await t.readAll([[a, 1], [sum, 9]]);
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), ["ws/st"]);
  assert.equal(a.value.workspaces.ws.items.length, 4);
  assert.equal(sum.value.workspaces.ws.itemCount, 4);
  assert.deepEqual(sum.value.workspaces.ws.items, []);
  t.store.runner.shutdown();
});

const summary = parseTopic({ topic: "workspaceMarks", summary: true })!;

test("the shell and the panel read frozen asks and options without copying them", async (ctx) => {
  const { t, a: shell } = await twoWorkspaces(summary);
  ctx.after(() => t.store.runner.shutdown());
  const creator = { email: "me@x.com" };
  const { decision, ...chat } = waiting("card", 1, 5, 30);
  const legacy = { seq: 6, options: [{ label: "A" }], message: { text: "Choose" } };
  const home = [
    { ...chat, card: decision },
    { ...row("old", 2, 20), creator, decision: legacy },
    { ...row("need", 3, 10), creator, need: { seq: 7, message: { text: "Help" } } },
  ];
  deepFreeze(home);
  // Committing the write derives database keys with asked(). Measure the projections from their one read.
  const clones = ctx.mock.method(globalThis, "structuredClone");
  const markedOf = t.views.markedOf.bind(t.views);
  const reads = ctx.mock.method(t.views, "markedOf", (station: string) => {
    const loaded = markedOf(station);
    clones.mock.resetCalls();
    return loaded;
  });
  t.set(rows("ws/st"), home);
  await t.read(shell, 1);
  assert.equal(shell.value.workspaces.ws.wait, 3);
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), ["ws/st"]);
  const loaded = reads.mock.calls[0]!.result!;
  assert.deepEqual(loaded.map((r) => r.id).sort(), ["card", "need", "old"]);
  const inputs = new Set(loaded.flatMap((r) => {
    const a = r.card ?? r.decision ?? r.need;
    return [r, a, a.message, a.card, a.options, a.card?.options].filter(Boolean);
  }));
  for (const input of inputs) assert.ok(Object.isFrozen(input));
  const copies = () => clones.mock.calls.filter((call) => inputs.has(call.arguments[0])).length;
  const first = copies();
  const panel = ui();
  t.subscribe(2, marksOf("ws"));
  await t.read(panel, 2);
  assert.deepEqual(panel.value.workspaces.ws.items.map((i: J) => [i.seq, i.options]), [[5, ["合"]], [6, ["A"]], [7, undefined]]);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual({ shell: first, panel: copies() - first }, { shell: 0, panel: 0 });
});

function detailsSince(before: typeof work) {
  const { markTexts, markOptions, markItems } = workSince(before);
  return { markTexts, markOptions, markItems };
}

test("the shell counts without making details and the panel opens and reopens from those same rows", async (ctx) => {
  const before = { ...work };
  const { t, a, home } = await twoWorkspaces(summary);
  ctx.after(() => t.store.runner.shutdown());
  const none = { markTexts: 0, markOptions: 0, markItems: 0 };
  assert.deepEqual(detailsSince(before), none);
  assert.equal(workSince(before).marked, 9);
  const reads = ctx.mock.method(t.views, "markedOf");
  const panel = ui();
  t.subscribe(2, marksOf("ws"));
  await t.read(panel, 2);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(detailsSince(before), { markTexts: 9, markOptions: 2, markItems: 9 });
  function checkFields() {
    for (const id of ["ws", "wb"]) {
      const { items, ...fields } = panel.value.workspaces[id];
      assert.deepEqual(a.value.workspaces[id], { ...fields, items: [], itemCount: items.length, itemTone: "alert", actionCount: fields.alert + (fields.wait ?? 0) });
    }
  }
  checkFields();
  const kept = (t.store.value(marksOf("ws")) as J).ok.workspaces.ws.items[1];
  t.store.unsubscribe(1, 2);
  // During eviction grace the panel still owns its reactive observer.
  await t.host.time.pass(EVICT_AFTER_MS + EVICT_AFTER_MS / 4);
  const live = t.store.liveTopics().map(topicKey);
  assert.ok(!live.includes(topicKey(marksOf("ws"))));
  assert.ok(live.includes(topicKey(summary)));
  const closed = { ...work };
  t.set(rows("ws/st"), [...home, waiting("new", 6, 7, 1)]);
  await t.read(a, 1);
  assert.equal(a.value.workspaces.ws.itemCount, 6);
  assert.deepEqual(detailsSince(closed), none);
  t.subscribe(3, marksOf("ws"));
  await t.read(panel, 3);
  checkFields();
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), ["ws/st"]);
  assert.deepEqual(detailsSince(closed), { markTexts: 1, markOptions: 1, markItems: 1 });
  assert.equal((t.store.value(marksOf("ws")) as J).ok.workspaces.ws.items[1], kept);
  assert.deepEqual(panel.value.workspaces.ws.items.find((i: J) => i.session === "new").options, ["合"]);
});

test("login words and expiry follow the open panel, and language and viewer changes reach both projections", async (ctx) => {
  const viewer = signal("me@x.com");
  const login = signal({ name: "gh", ends: 12345 });
  const t = setup({
    env: () => ({
      emailOf: () => viewer.get(),
      loginOf: (station, id) => (station === "ws/st" && id === "l1" ? login.get() : null),
    }),
  });
  ctx.after(() => {
    setCurrent("zh");
    t.store.runner.shutdown();
  });
  const [shell, panel] = [ui(), ui()];
  t.subscribe(1, summary);
  await t.read(shell, 1);
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws" }] }]);
  t.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: [{ id: "st", name: "studio" }] });
  t.set(prefs(), {});
  t.set(link("ws/st"), { state: "online" });
  const card = { type: "login", login: "l1" };
  const ask = { ...row("login", 1, 1), creator: { email: "me@x.com" }, card: { seq: 2, card, message: { seq: 2, text: "登录" }, before: [] } };
  const reads = ctx.mock.method(t.views, "markedOf");
  const before = { ...work };
  t.set(rows("ws/st"), [ask, ...Array.from({ length: 9 }, (_, i) => waiting("k" + i, 2 + i, 3, 10 + i))]);
  await t.read(shell, 1);
  const compact = () => shell.value.workspaces.ws;
  const items = () => panel.value.workspaces.ws.items;
  assert.deepEqual([compact().itemCount, compact().itemTone], [10, "wait"]);
  assert.deepEqual(detailsSince(before), { markTexts: 0, markOptions: 0, markItems: 0 });
  assert.equal(login.hasSubscribers(), false);
  assert.equal(reads.mock.callCount(), 1);
  t.subscribe(2, marksOf("ws"));
  await t.read(panel, 2);
  assert.deepEqual([items()[0].login, items()[0].what, items()[0].loginEnds], ["l1", "需要你登录 gh", 12345]);
  assert.deepEqual(items().filter((i: J) => i.options).map((i: J) => i.session), ["k8", "k7", "k6", "k5", "k4", "k3"]);
  const messages = shell.messages;
  const refresh = { ...work };
  login.set({ name: "npm", ends: 67890 });
  await t.readAll([[shell, 1], [panel, 2]]);
  assert.deepEqual([items()[0].what, items()[0].loginEnds], ["需要你登录 npm", 67890]);
  assert.equal(shell.messages, messages);
  assert.deepEqual(detailsSince(refresh), { markTexts: 1, markOptions: 0, markItems: 1 });
  assert.equal(reads.mock.callCount(), 1);
  setCurrent("en");
  t.set(prefs(), { lang: "en" });
  await t.readAll([[shell, 1], [panel, 2]]);
  assert.equal(items()[0].what, "Needs you to log in to npm");
  assert.equal(compact().label, panel.value.workspaces.ws.label);
  viewer.set("other@example.com");
  await t.readAll([[shell, 1], [panel, 2]]);
  assert.deepEqual([compact().itemCount, compact().itemTone, items()], [0, undefined, []]);
  assert.equal(login.hasSubscribers(), false);
});

test("an unsent message overrides a marked row once and a tied outbox-only chat follows it", async (ctx) => {
  const { t, a, now } = await twoWorkspaces(summary);
  ctx.after(() => t.store.runner.shutdown());
  const before = { ...work };
  t.set(rows("ws/st"), [waiting("card", 1, 5, now), row("tail", 2, now)]);
  for (const thread of [2, 1, 1]) {
    const id = t.views.outboxAdd("ws/st", thread, { text: "msg" + thread, attachments: [], quotes: [] });
    t.views.local.outboxState("ws/st", thread, id, "offline");
  }
  await t.read(a, 1);
  const ws = a.value.workspaces.ws;
  assert.deepEqual([ws.alert, ws.wait, ws.itemCount, ws.itemTone], [2, undefined, 2, "alert"]);
  assert.deepEqual(detailsSince(before), { markTexts: 0, markOptions: 0, markItems: 0 });
  const reads = ctx.mock.method(t.views, "markedOf");
  const panel = ui();
  t.subscribe(2, marksOf("ws"));
  await t.read(panel, 2);
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual(panel.value.workspaces.ws.items.map((i: J) => [i.session, i.kind, i.seq, i.what, i.options]), [
    ["card", "alert", 5, "msg1", undefined],
    ["tail", "alert", undefined, "msg2", undefined],
  ]);
});

test("workspace metadata scans each shared list once and takes all fields from the last occurrence", () => {
  let reads = 0;
  const accounts = [
    { workspaces: [{ get id() { reads++; return "ws"; }, name: "old", emoji: "old" }] },
    { workspaces: [{ id: "wb", name: "Labs" }, { id: "ws", name: "", icon: "new" }] },
  ];
  const home = workspaceMetaOf("ws");
  assert.deepEqual(home({ ok: accounts }), { name: "ws", emoji: null, icon: "new" });
  assert.deepEqual(workspaceMetaOf("wb")({ ok: accounts }), { name: "Labs", emoji: null, icon: null });
  assert.deepEqual(workspaceMetaOf("wc")({ ok: accounts }), { name: "wc", emoji: null, icon: null });
  assert.equal(reads, 1);
  assert.deepEqual(home({ ok: accounts.slice(0, 1) }), { name: "old", emoji: "old", icon: null });
  assert.deepEqual(home(undefined), { name: "ws", emoji: null, icon: null });
});

test("others sums each distinct workspace once, leaving out only the workspace itself", async (ctx) => {
  const { t, a } = await twoWorkspaces(summary);
  ctx.after(() => t.store.runner.shutdown());
  t.set({ topic: "workspace", workspace: "wc" }, { id: "wc", stations: [] });
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws" }, { id: "wb" }] }, { workspaces: [{ id: "wb" }, { id: "wc" }] }]);
  await t.read(a, 1);
  const { ws, wb, wc } = a.value.workspaces;
  assert.equal(a.value.badge, 9);
  assert.equal(ws.othersLabel, "其他 workspace：2 个出错 · 2 个有新消息");
  assert.equal(wb.othersLabel, "其他 workspace：1 个出错 · 2 个待你处理 · 2 个有新消息");
  assert.equal(wc.othersLabel, "其他 workspace：3 个出错 · 2 个待你处理 · 4 个有新消息");
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws" }] }]);
  await t.read(a, 1);
  assert.equal(a.value.workspaces.ws.others, undefined);
  assert.equal(a.value.workspaces.ws.othersLabel, undefined);
});

test("a_workspace_turned_off_on_the_notifications_page_says_so_and_adds_nothing_to_the_badge", async () => {
  const off = signal<string[]>([]);
  const heard = (w: string) => !off.get().includes(w);
  for (const topic of [marksOf("ws"), summary]) {
    const { t, a } = await twoWorkspaces(topic, heard);
    assert.deepEqual([a.value.workspaces.ws.muted, a.value.workspaces.wb.muted, a.value.badge], [undefined, undefined, 9]);
    off.set(["wb"]);
    await t.readAll([[a, 1]]);
    // (its own mark stays as it is: 待处理 can still show it when it is asked for)
    assert.deepEqual([a.value.workspaces.ws.muted, a.value.workspaces.wb.muted, a.value.workspaces.wb.badge, a.value.badge], [undefined, true, 4, 5]);
    assert.equal(a.value.workspaces.wb.alert, 2);
    if (topic === summary) assert.deepEqual([a.value.workspaces.ws.actionCount, a.value.workspaces.wb.actionCount], [3, 2]);
    else assert.equal(a.value.workspaces.wb.items.length, 4);
    off.set([]);
    await t.readAll([[a, 1]]);
    assert.deepEqual([a.value.workspaces.wb.muted, a.value.badge], [undefined, 9]);
    t.store.runner.shutdown();
  }
});
