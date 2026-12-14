import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionOps } from "./reference/ops-sessions.ts";
import { makeStore } from "./reference/store.ts";
import type { Hub } from "../src/sessions/hub.ts";
import { chatList } from "../src/sessions/others.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { readersOf } from "./reference.ts";
import { type ChatListFilter, type RecentChatList, searchChats, RECENT_CHAT_LIST, SEARCH_SCAN_LIST, SEARCH_SCAN_LIST_KEYS, SEARCH_SCAN_LIST_WIDE } from "../src/store/chat-list.ts";
import { Store } from "../src/store/store.ts";

for (const reader of [false, true]) test(`searching chats does not read people or other unused details (reader ${reader})`, async () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({ key: "agent", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "token", createdAt: 1, lastActiveAt: 1 });
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person',?,?,?)");
    for (let n = 0; n < 250; n++) {
      const thread = store.openThread("ember", "CHAT", `chat-${n}`, n % 10 === 0 ? `Matching title ${n}` : `Title ${n}`, null).id;
      store.joinThread(thread, "agent", "ember");
      put.run(thread, `person-${n}`, `words ${n}`, n);
    }
    const plain = makeStore(db, "/no-station-config");
    const common = { store, workspaces: () => [], wsOf: () => null, outsideChats: () => [], link: () => undefined };
    const old = { ...common, threadList: async () => sessionOps.threadList!(plain, {}) } as unknown as Hub;
    const expected = await chatList(old, "agent", { query: "MATCHING", limit: 5 });
    assert.match(expected, /\(20 more; raise limit or narrow query\)/);

    let visited = 0;
    db.function("visit_search_person", (_author) => { visited++; return 1; });
    const instrumented = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => target.prepare(sql.replace(
          "SELECT author FROM thread_people WHERE thread = ?",
          "SELECT author FROM thread_people WHERE thread = ? AND visit_search_person(author)",
        ));
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(store, "db", { value: instrumented, configurable: true });
    const read = makeStore(instrumented, "/no-station-config");
    const hub = { ...common,
      threadList: reader ? async () => sessionOps.threadList!(read, {}) : null,
      searchChatList: reader ? async (ws: string | null, home: string | null, limit: number, query: string) => sessionOps.searchChatList!(read, { ws, home, limit, query }) : null,
    } as unknown as Hub;
    assert.equal(await chatList(hub, "agent", { query: "MATCHING", limit: 5 }), expected);
    assert.equal(visited, 0, `the search read people from ${visited} chats although it does not show them`);
  } finally {
    Object.defineProperty(store, "db", { value: db, configurable: true });
    store.close();
  }
});

test("chat selection seeks each chat's messages and edits by their existing indexes", () => {
  const store = Store.open(":memory:");
  try {
    for (const [sql, args] of [[RECENT_CHAT_LIST, [null, null, 5]], [SEARCH_SCAN_LIST, [null, null]], [SEARCH_SCAN_LIST_KEYS, [null, null]]] as const) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String(r.detail));
      assert.ok(plan.some((p) => /SEARCH e USING INDEX .*entries.*thread=\? AND n=\?/.test(p)), plan.join("\n"));
      assert.ok(!plan.some((p) => /^SCAN [me](?:\s|$)/.test(p)), plan.join("\n"));
      if (sql === SEARCH_SCAN_LIST) assert.ok(plan.some((p) => /SEARCH x USING COVERING INDEX entries_edits \(thread=\? AND target=\?\)/.test(p)), plan.join("\n"));
      if (sql === SEARCH_SCAN_LIST_KEYS) assert.ok(!plan.some((p) => p.includes("entries_edits")), plan.join("\n"));
    }
  } finally { store.close(); }
});

test("empty-query and filtered searchChatList skip merged scans on excluded rows", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({ key: "agent", connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
      token: "token", createdAt: 1, lastActiveAt: 1 });
    const put = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person',?,?,?)");
    for (let n = 1; n <= 120; n++) {
      const title = n <= 2 ? null : `Chat ${n}`;
      const thread = store.openThread("ember", "CHAT", `chat-${n}`, title, null).id;
      store.joinThread(thread, "agent", "ember");
      store.setThreadClassification(thread, { project: n <= 10 ? "alpha" : "beta", force: true });
      put.run(thread, "person", n === 3 ? "findable alpha body" : `words ${n}`, 1000 + n);
    }
    const sqls: string[] = [];
    const instrumented = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { sqls.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    Object.defineProperty(store, "db", { value: instrumented, configurable: true });
    const emptyRes = store.searchChatList(null, null, 5, "", { project: "alpha" });
    assert.equal(emptyRes.total, 10);
    assert.deepEqual(emptyRes.threads.map((t) => t.thread.id), [10, 9, 8, 7, 6]);
    assert.ok(!sqls.some((s) => s.includes("FROM threads t") && s.includes("merged")), "empty-query driving SQL must not touch merged");

    const page2 = store.searchChatList(null, null, 5, "", { project: "alpha", offset: 8 });
    assert.deepEqual(page2.threads.map((t) => [t.thread.id, t.firstText]), [[2, "words 2"], [1, "words 1"]]);

    sqls.length = 0;
    const filtRes = store.searchChatList(null, null, 5, "findable alpha", { project: "alpha" });
    assert.equal(filtRes.total, 1);
    assert.deepEqual(filtRes.threads.map((t) => [t.thread.id, t.firstText]), [[3, "findable alpha body"]]);
    assert.ok(!sqls.some((s) => s.includes("FROM threads t") && s.includes("merged")), "filtered driving SQL must not touch merged");

    sqls.length = 0;
    const zeroRes = store.searchChatList(null, null, 5, "findable", { project: "missing" });
    assert.equal(zeroRes.total, 0);
    assert.ok(!sqls.some((s) => s.includes("merged")), "zero-candidate filtered search must not touch merged");
  } finally {
    Object.defineProperty(store, "db", { value: db, configurable: true });
    store.close();
  }
});

const binary = pionBinary();
for (const reader of [false, true]) {
  test(`empty search counts every match but reads details only on the page (reader ${reader})`,
    { skip: reader && !binary ? "the reader is not built here" : false }, async () => {
    const data = mkdtempSync(join(tmpdir(), "chat-page-"));
    const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
    const db = store.db;
    const program = reader ? readersOf(data, binary) : null;
    const page = async (filter: ChatListFilter, limit = 2): Promise<RecentChatList> => {
      if (!program) return store.searchChatList("here", "here", limit, "", filter);
      return JSON.parse(await program.read("searchChatList", { ws: "here", home: "here", query: "", limit, ...filter }, "en"));
    };
    try {
      for (const key of ["live", "archived", "away", "outside"]) {
        store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/work",
          token: key, createdAt: 1, lastActiveAt: 1, ws: key === "away" ? "there" : "here" });
      }
      db.exec("UPDATE sessions SET archived_at = 0 WHERE key = 'archived'");
      for (let id = 1; id <= 60; id++) {
        const t = store.openThread("ember", "CHAT", String(id), `chat ${id}`, null).id;
        store.joinThread(t, id === 1 ? "outside" : id === 58 ? "archived" : "live", "ember");
        if (id === 56) store.joinThread(t, "away", "ember");
        db.prepare(`UPDATE threads SET created_at = 10, home = ?, project = ?, hidden_at = ? WHERE id = ?`)
          .run(id === 60 ? "away" : id >= 58 ? "archived" : null, id === 56 ? "" : id === 55 ? "项目" : null, id === 57 ? 0 : null, t);
      }
      // All four sort keys tie except id. 59's archived home isn't a member. 60's home wins over its local member.
      const ids = (r: RecentChatList) => r.threads.map((t) => t.thread.id);
      const active = { archived: false, project: "" };
      const first = await page(active);
      assert.equal(first.total, 56);
      assert.deepEqual(ids(first), [59, 56]);
      assert.deepEqual(first.sessions.map((s) => s.key).sort(), ["away", "live"]);
      assert.deepEqual(ids(await page({ archived: true })), [58, 57]);
      assert.deepEqual(ids(await page({ project: "项目" })), [55]);
      assert.deepEqual(ids(await page({ ...active, offset: 55 })), [1]);
      assert.deepEqual(await page(active, 0), { threads: [], sessions: [], total: 0 });

      // Either reading the off-page wide row or encoding its member in JSON would fail. Check both traps independently.
      db.exec("ALTER TABLE threads ADD COLUMN probe AS (CASE WHEN id = 1 THEN abs(-9223372036854775808) END)");
      assert.throws(() => db.prepare("SELECT * FROM threads WHERE id = 1").get(), /overflow/);
      assert.deepEqual(ids(await page({ ...active, offset: 1 })), [56, 54]);
      db.exec("ALTER TABLE threads DROP COLUMN probe");
      db.exec("UPDATE sessions SET title = x'FF' WHERE key = 'outside'");
      assert.throws(() => db.prepare("SELECT json_object('title', title) FROM sessions WHERE key = 'outside'").get(), /BLOB/);
      assert.deepEqual(await page(active), first);
      if (program) {
        // peer_chat_list always supplies the optional keys, unlike the Node hub.
        const raw = await program.read("searchChatList", { ws: "here", home: "here", query: "", limit: 2,
          offset: 1, model: "", createdBy: "", project: null, archived: null }, "en");
        assert.deepEqual(ids(JSON.parse(raw)), [58, 57]);
      }
      assert.deepEqual(await page({ ...active, offset: 99 }), { threads: [], sessions: [], total: 56 });
      assert.deepEqual(await page({ project: "absent" }), { threads: [], sessions: [], total: 0 });
      db.exec("UPDATE sessions SET title = NULL WHERE key = 'outside'");
      db.exec("ALTER TABLE threads RENAME COLUMN project TO old_project");
      assert.equal((await page(active)).total, 57);
    } finally {
      program?.close();
      store.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
}

test("nonstandard page arguments keep the original search and its coercions", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    const inputs: [unknown, unknown][] = [
      ...[-1, 1.5, 501, Infinity, NaN, "2", ""].map((limit): [unknown, unknown] => [limit, {}]),
      ...[-1, 1.5, 2 ** 32, Infinity, NaN, "2", ""].map((offset): [unknown, unknown] => [2, { offset }]),
      [2, { archived: "true" }], [2, { project: null }], [2, { model: 2 }], [2, { createdBy: 1 }],
    ];
    for (const [limit, filter] of inputs) {
      const seen: string[] = [];
      const instrumented = new Proxy(db, {
        get(target, property) {
          if (property === "prepare") return (sql: string) => { seen.push(sql); return target.prepare(sql); };
          return Reflect.get(target, property, target);
        },
      });
      searchChats(instrumented, null, null, limit as number, "", () => null, undefined, filter as ChatListFilter);
      // A filter SQL cannot take as the page read does is applied to the whole rows, as before.
      const f = filter as ChatListFilter;
      assert.deepEqual(seen, [f.archived !== undefined || f.project !== undefined ? SEARCH_SCAN_LIST_WIDE : SEARCH_SCAN_LIST_KEYS]);
    }
  } finally { store.close(); }
});
