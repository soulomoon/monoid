// What another app shares into still.fail (share-in.ts): where it can go, the chat a thing from the same site went to
// last first, and into the composer of the one picked (a chat's, or a new chat's).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { Core } from "../src/core.ts";
import { dbName } from "../src/data.ts";
import { SqlError } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { messageOf, siteOf, splitShared } from "../src/share-in.ts";
import { flush, type FakeHost } from "../src/testing.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, chatsOf, overview, started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

async function ask(host: FakeHost, core: Core, ui: number, id: number, name: string, params: unknown): Promise<J> {
  call(core, ui, id, name, params);
  await host.settle();
  let out: { ok: J } | { error: J } | null = null;
  const rest: typeof host.emitted = [];
  for (const [c, m] of host.takeEmitted()) {
    const x = m as J;
    if (x.id === id && "ok" in x) out = { ok: x.ok };
    else if (x.id === id && "error" in x) out = { error: x.error };
    else rest.push([c, m]);
  }
  host.emitted.push(...rest);
  if (!out) throw new Error(`${name} not answered`);
  if ("error" in out) throw Object.assign(new Error(out.error.message), out.error);
  return out.ok;
}

const posted = (host: FakeHost, path: string) =>
  host.requests.filter((r) => r.method === "POST" && r.url.endsWith(`/admin/api${path}`)).map((r) => JSON.parse(new TextDecoder().decode(r.body!)));

const row = (id: string, thread: number, title: string, at: number, extra: J = {}) =>
  ({ id, session: id, thread, title, agents: [], last: null, unread: false, mine: true, lastActiveAt: at, connect: null, origin: null, ...extra });

const profile = {
  id: "p1", name: "p1@x.com", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" }, home: "/h", homeExists: true, model: null,
  models: ["claude-opus-5-5"], env: [], usedBy: [], loginCommand: "", check: { state: "ok", detail: "", checkedAt: 1 },
  quota: { state: "ok", windows: [], detail: null, checkedAt: 1 },
};

function answers(): J {
  return {
    ...base(),
    "GET /overview": { ...overview, profiles: [profile] },
    ...chatsOf([
      { ...row("k9", 9, "Slack 里的", 30, { origin: { channel: "C1", threadTs: "1.0" }, connect: "slack" }), last: { seq: 1 } },
      { ...row("k8", 8, "读书笔记", 20), last: { seq: 1 } },
      { ...row("k7", 7, "视频管理", 10), last: { seq: 3 } },
    ]),
    "POST /threads/7/messages": { n: 4 },
    "POST /threads/8/messages": { n: 2 },
    "POST /sessions": { key: "k10", thread: { id: 10 } },
    "POST /threads/10/messages": { n: 1 },
  };
}

test("a_link_shared_goes_into_the_composer_of_the_chat_picked_and_that_chat_comes_first_for_its_site", async () => {
  const { host, core } = await started(answers());
  const ui = core.connect();
  const values = new Map();
  const yt = "https://www.youtube.com/watch?v=abc";
  subscribe(core, ui, 1, { topic: "shareIn", scope: "ws", source: yt });
  await host.settle();
  apply(host, values);
  let view = v(values, 1);
  // Only still.fail's chats (a Slack chat takes no message from here), newest first; a new chat on the station.
  assert.deepEqual(view.items.map((i: J) => i.title), ["读书笔记", "视频管理"]);
  assert.equal(view.site, "youtube.com");
  assert.equal(view.kept ?? null, null);
  assert.deepEqual(view.stations, [{ station: "ws/st", name: "studio" }]);
  assert.equal(view.newOn, "ws/st");

  // Into that chat's composer as an attachment, beside what is written there already; nothing is sent.
  await ask(host, core, ui, 2, "composer.text", { key: "ws/st:k7", text: "先看这个" });
  const opened = await ask(host, core, ui, 3, "shareIn.open", { scope: "ws", source: yt, station: "ws/st", id: "k7" });
  assert.deepEqual(opened, { station: "ws/st", key: "ws/st:k7", session: "k7", thread: 7, title: "视频管理" });
  subscribe(core, ui, 4, { topic: "composer", key: "ws/st:k7" });
  await host.settle();
  apply(host, values);
  const links = () => v(values, 4).files.map((f: J) => f.link);
  assert.equal(v(values, 4).text, "先看这个");
  assert.deepEqual(links(), [{ url: yt, site: "youtube.com" }]);
  assert.equal(v(values, 4).ready, true);
  // Shared again: in it once.
  await ask(host, core, ui, 5, "shareIn.open", { scope: "ws", source: yt, station: "ws/st", id: "k7" });
  apply(host, values);
  assert.deepEqual(links(), [{ url: yt, site: "youtube.com" }]);
  assert.equal(posted(host, "/threads/7/messages").length, 0);

  // Another link from the site, by its short host: that chat first, saying why.
  const short = "看看这个 https://youtu.be/xyz";
  subscribe(core, ui, 6, { topic: "shareIn", scope: "ws", source: short });
  await host.settle();
  apply(host, values);
  view = v(values, 6);
  assert.deepEqual(view.items.map((i: J) => i.title), ["视频管理", "读书笔记"]);
  assert.deepEqual(view.kept, { station: "ws/st", id: "k7", text: "youtube.com 的链接上次发到这里" });
  // What is typed narrows the list.
  subscribe(core, ui, 7, { topic: "shareIn", scope: "ws", source: short, query: "读书" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 7).items.map((i: J) => i.title), ["读书笔记"]);

  // Sent: the words, then the link's (its title on a line, then it).
  await ask(host, core, ui, 50, "shareIn.open", { scope: "ws", source: "https://a.com/x", title: "A 的标题", station: "ws/st", id: "k7" });
  const taken = await ask(host, core, ui, 51, "composer.take", { key: "ws/st:k7" });
  assert.equal(taken.text, `先看这个\n${yt}\nA 的标题\nhttps://a.com/x`);
  assert.deepEqual(taken.attachments, []);

  // Text from another app, into the workspace's new chat's composer, to start on the station, with the title the app
  // gave.
  const made = await ask(host, core, ui, 8, "shareIn.open", { scope: "ws", source: "一段笔记", title: "标题", station: "ws/st" });
  assert.deepEqual(made, { station: "ws/st", key: "new:ws" });
  subscribe(core, ui, 9, { topic: "composer", key: "new:ws" });
  subscribe(core, ui, 10, { topic: "newChat", scope: "ws" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 9).text, "标题\n一段笔记");
  assert.equal(v(values, 10).kept, "st");
  assert.equal(posted(host, "/sessions").length, 0);
  // A page that keeps a new chat's words by a key of its own (the phone web's, before its station): there.
  await ask(host, core, ui, 11, "shareIn.open", { scope: "ws", source: "另一段", station: "ws/st", key: "new:" });
  subscribe(core, ui, 12, { topic: "composer", key: "new:" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 12).text, "另一段");
  core.close();
});

test("a share reply lets the window close with the draft already committed", async () => {
  const { host, core } = await started(answers());
  const account = dbName("s1");
  const db = host.sqls.get(account)!.db;
  const ui = core.connect();
  const emit = host.emit.bind(host);
  const url = "https://example.org/shared";
  const replies: { committed: boolean; drafts: unknown[][] }[] = [];
  host.emit = (client, message) => {
    if (client === ui && "id" in message && message.id === 40 && "ok" in message) {
      replies.push({
        committed: !db.isTransaction,
        drafts: host.rows(account, "SELECT json FROM draft WHERE station = ? AND chat = ?", ["ws/st", "k7"]),
      });
    }
    emit(client, message);
  };
  try {
    const before = host.time.now();
    call(core, ui, 40, "shareIn.open", { scope: "ws", source: `Some notes\n${url}`, title: "Page", station: "ws/st", id: "k7" });
    await flush();
    assert.equal(host.time.now(), before);
    const [replied] = replies;
    assert.ok(replied);
    assert.deepEqual(replied.drafts.map(([json]) => {
      const { text, links } = JSON.parse(json as string);
      return { text, links };
    }), [{ text: "Some notes", links: [{ url, title: "Page", site: "example.org" }] }]);
    assert.equal(replied.committed, true);
  } finally { core.close(); }
});

const sharedUrl = "https://example.org/shared";
const sharedParams = { scope: "ws", station: "ws/st", id: "k7", source: `Some notes\n${sharedUrl}`, title: "Page" };
const storedDrafts = (host: FakeHost) => host.rows(dbName("s1"), "SELECT chat, json FROM draft ORDER BY chat").map(([chat, json]) => {
  const { text, links } = JSON.parse(json as string);
  return { chat, text, links };
});
const sharedDraft = (chat: string) => ({ chat, text: "Some notes", links: [{ url: sharedUrl, title: "Page", site: "example.org" }] });

test("sharing to a locally created chat commits the draft under its original key", async () => {
  const { host, core } = await started(answers());
  const local = core.inner.views.local;
  const original = local.pendingNew("ws/st", { runtime: "claude" });
  local.pendingMade(original, "k7", 7);
  try {
    const opened = await ask(host, core, core.connect(), 40, "shareIn.open", sharedParams);
    assert.equal(opened.key, "ws/st:k7");
    assert.deepEqual(storedDrafts(host), [sharedDraft(original)]);
  } finally { core.close(); }
});

test("retrying a share commits its draft after SQLite recovers", async (t) => {
  const { host, core } = await started(answers());
  const ui = core.connect();
  const sql = host.sqls.get(dbName("s1"))!;
  const exec = sql.exec.bind(sql);
  core.inner.data.verifiedOf("ws/st")!.commitNow();
  let blocked = true;
  t.mock.method(sql, "exec", (query: string) => {
    if (blocked && query === "BEGIN IMMEDIATE") throw new SqlError("database is locked", "busy");
    return exec(query);
  });
  try {
    await assert.rejects(ask(host, core, ui, 40, "shareIn.open", sharedParams), { code: "storage" });
    assert.deepEqual(storedDrafts(host), []);
    blocked = false;
    await ask(host, core, ui, 41, "shareIn.open", sharedParams);
    assert.deepEqual(storedDrafts(host), [sharedDraft("k7")]);
  } finally {
    blocked = false;
    core.close();
  }
});

test("a share cannot report success if its workspace uses an in-memory database fallback", async () => {
  const { host, core } = await started(answers(), 0, undefined, ({ host }) => {
    host.openDbHook = (name) => name === dbName("s1") ? new SqlError("unable to open database file", "other") : null;
    host.memoryDb = () => new NodeSql(new DatabaseSync(":memory:"));
  });
  try {
    const db = core.inner.data.verifiedOf("ws/st");
    assert.ok(db, "the workspace can still be read in memory");
    assert.equal(core.inner.data.isPersistentDb(db), false);
    await assert.rejects(ask(host, core, core.connect(), 40, "shareIn.open", sharedParams), { code: "storage" });
  } finally { core.close(); }
});

test("a_shared_things_link_goes_as_an_attachment_and_the_words_around_it_as_words", () => {
  assert.deepEqual(splitShared("https://youtu.be/x", "视频标题"), { link: { url: "https://youtu.be/x", title: "视频标题", site: "youtube.com" }, words: "" });
  // An app's "<title> <link>": its title.
  assert.deepEqual(splitShared("【装 NAS】 https://b23.tv/abc", null), { link: { url: "https://b23.tv/abc", title: "【装 NAS】", site: "bilibili.com" }, words: "" });
  // A selection with the page's link: the words stay words.
  assert.deepEqual(splitShared("第一行\n第二行\nhttps://a.com/p", "页面"), { link: { url: "https://a.com/p", title: "页面", site: "a.com" }, words: "第一行\n第二行" });
  assert.deepEqual(splitShared("一段笔记", "标题"), { link: null, words: "标题\n一段笔记" });
  // Who shared it, left out: the same video shared twice is one link.
  assert.equal(splitShared("https://youtube.com/watch?v=aqz-KE-bpKQ&si=Eq6lNagYjz_4el6I", null).link?.url, "https://youtube.com/watch?v=aqz-KE-bpKQ");
  assert.equal(splitShared("https://www.bilibili.com/video/BV1x?spm_id_from=333.1&vd_source=ab&t=30", null).link?.url, "https://www.bilibili.com/video/BV1x?t=30");
});

test("a_shared_link_keeps_balanced_parentheses_without_taking_the_surrounding_closer", () => {
  const url = "https://en.wikipedia.org/wiki/Function_(mathematics)";
  assert.deepEqual(splitShared(url, "Function"), { link: { url, title: "Function", site: "en.wikipedia.org" }, words: "" });
  assert.deepEqual(splitShared(`Read (${url}) next`, "Function"), { link: { url, title: "Function", site: "en.wikipedia.org" }, words: "Read () next" });
  assert.equal(splitShared("https://example.org/a_(b_(c))?utm_source=app#part_(1)", null).link?.url, "https://example.org/a_(b_(c))#part_(1)");
  assert.equal(splitShared("https://example.org/a_%28b%29", null).link?.url, "https://example.org/a_%28b%29");
  assert.equal(splitShared("https://) https://example.org/a_(b)", null).link?.url, "https://example.org/a_(b)");
  assert.deepEqual(splitShared("Read (https://example.org/a) next", "Page"), { link: { url: "https://example.org/a", title: "Page", site: "example.org" }, words: "Read () next" });
});

test("a_parenthesized_page_url_shared_into_a_chat_is_sent_whole", async () => {
  const { host, core } = await started(answers());
  const ui = core.connect(), values = new Map();
  const url = "https://en.wikipedia.org/wiki/Function_(mathematics)";
  try {
    await ask(host, core, ui, 1, "shareIn.open", { scope: "ws", source: url, title: "Function", station: "ws/st", id: "k7" });
    subscribe(core, ui, 2, { topic: "composer", key: "ws/st:k7" });
    await host.settle();
    apply(host, values);
    assert.deepEqual(v(values, 2).files.map((f: J) => f.link), [{ url, title: "Function", site: "en.wikipedia.org" }]);
    assert.equal(v(values, 2).text, "");
    const taken = await ask(host, core, ui, 3, "composer.take", { key: "ws/st:k7" });
    assert.equal(taken.text, `Function\n${url}`);
  } finally { core.close(); }
});

test("a_shared_things_site_and_message", () => {
  assert.equal(siteOf("https://m.bilibili.com/video/BV1"), "bilibili.com");
  assert.equal(siteOf("【标题】 https://b23.tv/abc"), "bilibili.com");
  assert.equal(siteOf("https://youtu.be/x"), "youtube.com");
  assert.equal(siteOf("没有链接"), null);
  assert.equal(messageOf("https://a.com/x", "A 的标题", null), "A 的标题\nhttps://a.com/x");
  assert.equal(messageOf("A 的标题 https://a.com/x", "A 的标题", " 说一句 "), "说一句\n\nA 的标题 https://a.com/x");
});

test("a_shared_link_stops_before_cjk_and_fullwidth_punctuation_and_keeps_trailing_words", () => {
  assert.deepEqual(splitShared("资料在 https://example.org/guide。明天讨论", null), {
    link: { url: "https://example.org/guide", site: "example.org" },
    words: "资料在 。明天讨论",
  });
  assert.deepEqual(splitShared("看这个（https://example.org/doc），再回复", "文档"), {
    link: { url: "https://example.org/doc", title: "文档", site: "example.org" },
    words: "看这个（），再回复",
  });
  assert.deepEqual(splitShared("参考「https://example.org/spec」和《说明》", null), {
    link: { url: "https://example.org/spec", site: "example.org" },
    words: "参考「」和《说明》",
  });
});

test("shareIn_pins_kept_target_beyond_top_30_when_query_is_empty", async () => {
  const rows = Array.from({ length: 32 }, (_, i) => ({
    ...row(`k${i}`, 100 + i, `对话 ${i}`, 10_000 - i * 10),
    last: { seq: 1 },
  }));
  const { host, core } = await started({
    ...base(),
    "GET /overview": { ...overview, profiles: [profile] },
    ...chatsOf(rows),
  });
  const ui = core.connect();
  const values = new Map();
  try {
    await ask(host, core, ui, 1, "shareIn.open", {
      scope: "ws",
      source: "https://example.com/article",
      station: "ws/st",
      id: "k31",
    });
    subscribe(core, ui, 2, { topic: "shareIn", scope: "ws", source: "https://example.com/next", query: "" });
    await host.settle();
    apply(host, values);
    const view = v(values, 2);
    assert.equal(view.loading, false);
    assert.equal(view.kept?.id, "k31");
    assert.equal(view.items.length, 30);
    assert.equal(view.items[0].id, "k31");
  } finally {
    core.close();
  }
});

test("shareIn_shows_loading_during_initial_chat_find_backfill_and_refreshes_when_done", async () => {
  const { host, core } = await started(answers());
  try {
    await host.settle();
    const db = core.inner.data.verifiedOf("ws/st")!;
    db.commitNow();
    const sql = host.sqls.get(dbName("s1"))!;
    // Simulate an older DB whose `chat_find` table has not been backfilled yet.
    sql.exec("DELETE FROM chat_find");
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_find fill', '')");
    db.chatFind.reset();

    const ui = core.connect();
    const values = new Map();
    host.takeEmitted();
    subscribe(core, ui, 1, { topic: "shareIn", scope: "ws", source: "https://example.com/a", query: "" });
    await host.settle();
    const emitted1 = host.takeEmitted();
    const firstMsg = emitted1.find(([, m]) => (m as J).id === 1 && "value" in (m as J))?.[1] as J;
    assert.ok(firstMsg, "shareIn emitted initial value");
    assert.equal(firstMsg.value.loading, true, "shareIn must report loading while chat_find is empty and backfilling");
    assert.deepEqual(firstMsg.value.items, []);
    host.emitted.push(...emitted1);
    apply(host, values);

    // Let the maintenance register (`chat.find`) run to completion with no station events.
    await host.advance(10_000);
    await host.settle();
    apply(host, values);
    const after = v(values, 1);
    assert.equal(after.loading, false, "shareIn must clear loading once chat.find finishes");
    assert.deepEqual(after.items.map((i: J) => i.title), ["读书笔记", "视频管理"]);
  } finally {
    core.close();
  }
});

test("shareIn_with_query_shows_loading_when_index_has_unrelated_rows_and_target_not_backfilled", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /overview": { ...overview, profiles: [profile] },
    ...chatsOf([
      { ...row("k1", 1, "Ordinary conversation", 20), last: { seq: 1 } },
      { ...row("k2", 2, "Unique target", 10), last: { seq: 1 } },
    ]),
  });
  try {
    await host.settle();
    const db = core.inner.data.verifiedOf("ws/st")!;
    db.commitNow();
    const sql = host.sqls.get(dbName("s1"))!;
    // Keep "Ordinary conversation" (k1) indexed in `chat_find`, but simulate "Unique target" (k2) not backfilled yet.
    sql.run("DELETE FROM chat_find WHERE id = 'k2'");
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_find fill', '')");
    db.chatFind.reset();

    const ui = core.connect();
    const values = new Map();
    host.takeEmitted();
    subscribe(core, ui, 1, { topic: "shareIn", scope: "ws", source: "https://example.com/a", query: "Unique target" });
    await host.settle();
    const emitted1 = host.takeEmitted();
    const firstMsg = emitted1.find(([, m]) => (m as J).id === 1 && "value" in (m as J))?.[1] as J;
    assert.ok(firstMsg, "shareIn emitted initial value");
    assert.equal(firstMsg.value.loading, true, "queried shareIn must report loading when target row is not backfilled yet");
    assert.deepEqual(firstMsg.value.items, []);
    host.emitted.push(...emitted1);
    apply(host, values);

    await host.advance(10_000);
    await host.settle();
    apply(host, values);
    const after = v(values, 1);
    assert.equal(after.loading, false, "queried shareIn must clear loading once chat.find finishes");
    assert.deepEqual(after.items.map((i: J) => i.title), ["Unique target"]);
  } finally {
    core.close();
  }
});
