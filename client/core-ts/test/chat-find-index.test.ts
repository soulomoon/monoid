// Generic chat_find engine in TS core:
// - 1x vs 3x bounded SQLite work for `@` menu (`chatSearch`), `search`, and `shareIn`
// - All 3 entry points: by words (`chatFindRanked`/`chatFindRecent`/`chatFindOutside`), batch by id (`chatFindByIds`), batch by link (`chatFindByLinks`)
// - Alternating Pion <-> TS DB opens keep the table/index/triggers without rebuilding
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  CHAT_FIND_MAKING,
  CHAT_FIND_ORIGIN,
  CHAT_FIND_OUTSIDE,
  CHAT_FIND_PENDING,
  type ChatFindMaker,
  ChatFindState,
  chatFindRankedFallback,
  chatFindRecentFallback,
  chatFindAllMade,
  chatFindDrive,
  chatFindFillAt,
  chatFindFillPart,
  chatFindGrams,
  chatFindQueryGrams,
  ensureChatFind,
} from "../src/db/chat-find.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../src/hosts/wasm-sql.ts";
import { AccountDb } from "../src/db/account.ts";
import { ensureChatColumns, migrate } from "../src/db/schema.ts";
import { holdLanguage } from "../src/i18n.ts";
import { FakeHost } from "../src/testing.ts";
import { setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

function openFreshDb(): NodeSql {
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  ensureChatFind(sql);
  return sql;
}

function insertChats(sql: NodeSql, station: string, n: number): void {
  sql.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < n; i++) {
    const id = `c-${i}`;
    const title = i % 10 === 0 ? `Deploy plan ${i}` : `迁移任务 ${i}`;
    const doc = JSON.stringify({
      id,
      session: id,
      thread: i + 1,
      title,
      agents: [{ key: id, runtime: "claude" }],
      lastActiveAt: 1000 + i,
      ...(i % 15 === 1 ? { origin: { surface: "slack", channel: "C1" }, connect: "c-slack" } : {}),
      ...(i % 20 === 2 ? { outside: "OtherWS" } : {}),
    });
    sql.run(
      "INSERT INTO chat (station, archived, id, ord, thread, session, last_active, json) VALUES (?, 0, ?, ?, ?, ?, ?, ?)",
      [station, id, i, i + 1, id, 1000 + i, doc],
    );
  }
  sql.exec("COMMIT");
}

test("chat_find: TS and Pion keys coexist without dropping or recreating the table", () => {
  const sql = openFreshDb();
  const st = "ws/st1";
  insertChats(sql, st, 25);
  // Simulate Pion having derived all rows under `pion/1/zh/`
  sql.exec("BEGIN IMMEDIATE");
  sql.run("UPDATE chat_find SET key = 'pion/1/zh/', title = 'pion-title', rest = ''");
  sql.exec("COMMIT");
  assert.equal(chatFindAllMade(sql, "pion/1/zh/"), true);
  assert.equal(chatFindAllMade(sql, "ts/1/zh/"), false);

  // Re-running ensureChatFind (simulating TS opening a Pion DB) must NOT drop/recreate chat_find or reset fill
  const before = sql.all("SELECT count(*) FROM chat_find WHERE key = 'pion/1/zh/'")[0]![0];
  ensureChatFind(sql);
  const after = sql.all("SELECT count(*) FROM chat_find WHERE key = 'pion/1/zh/'")[0]![0];
  assert.equal(before, 25);
  assert.equal(after, 25, "ensureChatFind must keep existing rows without rebuilding");
  assert.equal(chatFindFillAt(sql), null);

  // TS derives in bounded steps under `ts/1/zh/`
  const state = new ChatFindState();
  let steps = 0;
  while (state.hasLeft(sql, "ts/1/zh/")) {
    sql.exec("BEGIN IMMEDIATE");
    const res = state.makePart(sql, "ts/1/zh/", 10, (r) => ({
      station: r.station,
      id: r.id,
      thread: r.thread,
      lastActive: r.lastActive,
      flags: 0,
      session: r.id,
      agents: `\n${r.id}\n`,
      shared: "\n",
      title: `deploy plan ${r.id}`,
      rest: "",
    }));
    sql.exec("COMMIT");
    state.noted(res.made, res.gone);
    steps++;
    assert.ok(steps < 10);
  }
  assert.equal(chatFindAllMade(sql, "ts/1/zh/"), true);
  assert.ok(steps >= 3, "derived in bounded batches of 10");
  sql.close();
});

test("chat_find: upgrade fill marks existing rows in bounded steps without O(N) open", () => {
  const sql = openFreshDb();
  const st = "ws/st1";
  insertChats(sql, st, 50);
  // Simulate an older DB before chat_find existed
  sql.exec("DROP TRIGGER chat_find_put; DROP TRIGGER chat_find_set; DROP TRIGGER chat_find_drop; DROP TABLE chat_find;");
  sql.run("DELETE FROM meta WHERE key IN ('kept chat_find', 'chat_find fill')");
  ensureChatFind(sql);
  assert.equal(chatFindFillAt(sql), 0, "existing chat rows start fill from rowid 0");
  let fillSteps = 0;
  while (true) {
    const at = chatFindFillAt(sql);
    if (at === null) break;
    sql.exec("BEGIN IMMEDIATE");
    chatFindFillPart(sql, at, 15);
    sql.exec("COMMIT");
    fillSteps++;
    assert.ok(fillSteps < 10);
  }
  assert.ok(fillSteps >= 4, "filled 50 rows in bounded batches of 15");
  assert.equal(sql.all("SELECT count(*) FROM chat_find")[0]![0], 50);
  sql.close();
});

test("chat_find: TS three entry points (words, batch by id, batch by link) and shareIn flags", async () => {
  const t = setup({ all: true });
  const now = t.host.nowMs();
  t.set(workspace(), { id: "ws", stations: [{ id: "st", name: "Studio", last_seen: null, version: null }] });
  const st = "ws/st";
  const rows: J[] = [];
  for (let i = 0; i < 30; i++) {
    rows.push({
      id: `c-${i}`,
      session: `c-${i}`,
      thread: i + 1,
      title: i % 5 === 0 ? `Deploy release ${i}` : `日常讨论 ${i}`,
      agents: [{ key: `c-${i}`, runtime: "claude" }],
      unread: false,
      mine: true,
      lastActiveAt: now - (30 - i) * 1000,
      ...(i === 29 ? { origin: { surface: "slack", channel: "C1" }, connect: "c-slack" } : {}),
      ...(i === 28 ? { outside: "OtherWS" } : {}),
    });
  }
  t.set({ topic: "chatRows", station: st }, rows);
  await t.host.settle();

  // Entry 1: by words (`chatSearch`)
  const u = ui();
  t.subscribe(1, { topic: "chatSearch", scope: "ws", query: "deploy", limit: 8 });
  await t.read(u, 1);
  assert.equal(u.value.items.length, 6);
  assert.equal(u.value.items[0].id, "c-25");

  // Entry 1 (shareIn flags): excludes origin (c-29) and outside (c-28)
  const shareRows = t.views.shareInRows("ws", "", 30)!;
  assert.ok(!shareRows.some((r: J) => r.id === "c-29" || r.id === "c-28"), "shareIn leaves out origin and outside");
  assert.equal(shareRows.length, 28);

  // Entry 2: batch lookup by id
  const byIds = t.data.chatFindByIds([[st, "c-0"], [st, "c-5"], [st, "missing"]], { columnsOnly: true });
  assert.equal(byIds.size, 2);
  assert.equal(byIds.get(`${st}\u0001c-0`)?.title, "Deploy release 0");
  assert.equal(byIds.get(`${st}\u0001c-5`)?.title, "Deploy release 5");

  // Entry 3: batch lookup by link
  const l0 = "https://still.fail/w/ws/s/st/chats/c-0";
  const l5 = "https://still.fail/chats/c-5";
  const byLinks = t.data.chatFindByLinks(
    [l0, l5, "https://example.com/other"],
    (link) => {
      if (link === l0) return { station: st, id: "c-0" };
      if (link === l5) return { station: st, id: "c-5" };
      return null;
    },
    { columnsOnly: true },
  );
  assert.equal(byLinks.size, 2);
  assert.equal(byLinks.get(l0)?.title, "Deploy release 0");
  assert.equal(byLinks.get(l5)?.title, "Deploy release 5");
  assert.equal(t.views.chatTitleOfLink(l0), "Deploy release 0");
  assert.equal(t.views.chatTitleOfLink(l5, st), "Deploy release 5");
  // Also verify flag constants match Pion
  assert.equal(CHAT_FIND_PENDING | CHAT_FIND_ORIGIN | CHAT_FIND_OUTSIDE, 49);
});

test("chat_find gram: Unicode scalar extraction, 0-hit O(1) short-circuit, v1->v2 upgrade, and cleanup", () => {
  // Scalar extraction: ASCII, CJK, emoji (surrogate pairs), whitespace boundaries
  const g1 = chatFindGrams("ab\tcd\nef\rgh");
  assert.ok(g1.has("a") && g1.has("ab") && g1.has("cd") && g1.has("ef") && g1.has("gh"));
  assert.ok(!g1.has("bc") && !g1.has("de") && !g1.has("fg") && !g1.has(" "));
  const gEmoji = chatFindGrams("🚀🔥✨");
  assert.deepEqual([...gEmoji].sort(), ["✨", "🔥", "🔥✨", "🚀", "🚀🔥"].sort());
  assert.deepEqual(chatFindQueryGrams("迁"), ["迁"]);
  assert.deepEqual(chatFindQueryGrams("🚀"), ["🚀"]);
  assert.deepEqual(chatFindQueryGrams("zzz"), ["zz"]);
  assert.deepEqual(chatFindQueryGrams("迁移任务"), ["迁移", "移任", "任务"]);
  assert.deepEqual(chatFindQueryGrams("🚀🔥✨"), ["🚀🔥", "🔥✨"]);

  // Upgrade from v1 (`kept chat_find` = "1", no `chat_find_gram`) -> v2 creates gram table + starts fill
  const sql = openFreshDb();
  const st = "ws/st1";
  insertChats(sql, st, 20);
  sql.exec("DROP TABLE chat_find_gram");
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('kept chat_find', '1')");
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_find fill', 'done')");
  ensureChatFind(sql);
  assert.equal(sql.all("SELECT value FROM meta WHERE key = 'kept chat_find'")[0]![0], CHAT_FIND_MAKING);
  assert.equal(chatFindFillAt(sql), 0, "v1->v2 upgrade resets fill for existing chats");
  while (true) {
    const at = chatFindFillAt(sql);
    if (at === null) break;
    sql.exec("BEGIN IMMEDIATE");
    chatFindFillPart(sql, at, 50);
    sql.exec("COMMIT");
  }
  const state = new ChatFindState();
  const key = "ts/1/zh/";
  sql.exec("BEGIN IMMEDIATE");
  state.makePart(sql, key, 50, (r) => {
    const doc = JSON.parse(r.json!);
    return {
      station: r.station,
      id: r.id,
      thread: r.thread,
      lastActive: r.lastActive,
      flags: 0,
      session: r.id,
      agents: `\n${r.id}\n`,
      shared: "\n",
      title: String(doc.title ?? "").toLowerCase(),
      rest: r.id === "c-1" ? "🚀🔥 unique-rest" : "",
    };
  });
  sql.exec("COMMIT");

  // 0-hit short-circuit
  assert.deepEqual(chatFindDrive(sql, "titled", key, ["zzz"]), { kind: "empty" });
  assert.deepEqual(chatFindDrive(sql, "titled", key, ["龍"]), { kind: "empty" });
  assert.deepEqual(chatFindDrive(sql, "rest", key, ["deploy", "zzz"]), { kind: "empty" });
  // Station-name fallback in rest
  assert.deepEqual(chatFindDrive(sql, "rest", key, ["maple"], [[st, "maple"]]), { kind: "recent" });
  // Emoji in rest drives from kind=1
  const emojiDrive = chatFindDrive(sql, "rest", key, ["🚀🔥"]);
  assert.deepEqual(emojiDrive, { kind: "gram", gramKind: 1, gram: "🚀🔥" });

  // Delete chat removes its gram rows
  const c1Cid = Number(sql.all("SELECT rowid FROM chat_find WHERE station = ? AND id = 'c-1'", [st])[0]![0]);
  sql.run("DELETE FROM chat WHERE station = ? AND id = 'c-1'", [st]);
  sql.exec("BEGIN IMMEDIATE");
  state.makePart(sql, key, 50, () => {
    throw new Error("should be gone");
  });
  sql.exec("COMMIT");
  assert.equal(sql.all("SELECT count(*) FROM chat_find_gram WHERE cid = ?", [c1Cid])[0]![0], 0);
  sql.close();
});

test("chat_find gram: P2 #4 regression - failed v1->v2 migration leaves chatFindVerified=false and never queries missing gram table", () => {
  const raw = new DatabaseSync(":memory:");
  const baseSql = new NodeSql(raw);
  migrate(baseSql);
  ensureChatColumns(baseSql, () => ({ state: null, watched: false }));
  // Seed a v1 chat_find schema (WITHOUT ROWID, no gram_active, no chat_find_gram)
  baseSql.exec(
    "CREATE TABLE chat_find (station TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, last_active INTEGER NOT NULL, thread INTEGER, flags INTEGER NOT NULL DEFAULT 0, session TEXT, agents TEXT, shared TEXT, title TEXT, rest TEXT, PRIMARY KEY (station, id)) WITHOUT ROWID",
  );
  baseSql.exec("CREATE INDEX chat_find_recent ON chat_find (key, last_active DESC, station, id)");
  baseSql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('kept chat_find', '1')");
  baseSql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_find fill', 'done')");
  insertChats(baseSql, "ws/st1", 5);

  // Wrap Sql to fail CREATE TABLE chat_find_gram with SQLITE_FULL
  const failingSql = {
    exec(s: string) {
      if (s.includes("CREATE TABLE chat_find_gram")) throw new Error("SQLITE_FULL: database or disk is full");
      return baseSql.exec(s);
    },
    run: (s: string, p?: readonly unknown[]) => baseSql.run(s, p as never),
    all: (s: string, p?: readonly unknown[]) => baseSql.all(s, p as never),
    close: () => baseSql.close(),
  };

  const db = new AccountDb(
    "sub-1",
    "acct-1",
    failingSql as never,
    { fork: () => {}, run: () => {} } as never,
    { state: () => null, watched: () => false, tone: () => null, asks: () => false },
  );
  assert.equal(db.chatFindVerified, false, "failed migration leaves chatFindVerified=false");
  assert.equal(
    db.maintTasks().some((t) => t.name === "chat.find"),
    false,
    "maintTasks omits chat.find when unverified",
  );
  assert.equal(
    db.chatFindSettle("ts/1/zh/", () => {
      throw new Error("maker must not run when unverified");
    }),
    false,
    "chatFindSettle is a safe no-op when unverified",
  );
  // Original v1 table was rolled back intact and chat_find_gram does not exist
  assert.equal(baseSql.all("SELECT name FROM sqlite_master WHERE name = 'chat_find_gram'").length, 0);
  assert.equal(baseSql.all("SELECT value FROM meta WHERE key = 'kept chat_find'")[0]![0], "1");
  baseSql.close();
});

// The `chat` fallback (`chat_find` rolled back by a full disk) walks `chat_recent` a page at a time and stops once it
// holds what it answers: what it reads stays the same at 1x and 3x the chats.
async function fallbackRun(n: number) {
  const raw = new DatabaseSync(":memory:");
  const baseSql = new NodeSql(raw, true);
  migrate(baseSql);
  ensureChatColumns(baseSql, () => ({ state: null, watched: false }));
  // Seed a v1 chat_find schema so opening attempts v1->v2 migration
  baseSql.exec(
    "CREATE TABLE chat_find (station TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, last_active INTEGER NOT NULL, thread INTEGER, flags INTEGER NOT NULL DEFAULT 0, session TEXT, agents TEXT, shared TEXT, title TEXT, rest TEXT, PRIMARY KEY (station, id)) WITHOUT ROWID",
  );
  baseSql.exec("CREATE INDEX chat_find_recent ON chat_find (key, last_active DESC, station, id)");
  baseSql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('kept chat_find', '1')");
  baseSql.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_find fill', 'done')");

  const read = { on: false, rows: 0, bytes: 0, statements: 0 };
  const failingSql = {
    exec(s: string) {
      if (s.includes("CREATE TABLE chat_find_gram")) throw new Error("SQLITE_FULL: database or disk is full");
      return baseSql.exec(s);
    },
    run: (s: string, p?: readonly unknown[]) => baseSql.run(s, p as never),
    all: (s: string, p?: readonly unknown[]) => {
      const rows = baseSql.all(s, p as never);
      if (read.on && /\bFROM chat AS c\b/.test(s)) {
        read.statements++;
        read.rows += rows.length;
        read.bytes += JSON.stringify(rows).length;
      }
      return rows;
    },
    close: () => baseSql.close(),
  };

  const host = new FakeHost();
  host.openDbHook = () => failingSql as never;
  const t = setup({ all: true, host });
  const now = t.host.nowMs();
  t.set(workspace(), { id: "ws", stations: [{ id: "st", name: "Studio", last_seen: null, version: null }] });
  t.set({ topic: "workspace", workspace: "ws2" }, { id: "ws2", stations: [{ id: "far", name: "Far", last_seen: null, version: null }] });
  const row = (id: string, title: string, at: number) => ({
    id,
    session: id,
    thread: null,
    title,
    agents: [{ key: id, runtime: "claude" }],
    unread: false,
    mine: true,
    lastActiveAt: at,
  });
  const rows = [];
  // The oldest: the one titled so.
  rows.push(row("old", "Zebra unique", now - (n + 10) * 1000));
  // (Ids and titles of one width at 1x and 3x, so the bytes read compare.)
  const pad = (i: number) => String(i).padStart(5, "0");
  for (let i = 0; i < n; i++) rows.push(row(`d-${pad(i)}`, `Deploy release ${pad(i)}`, now - (n - i) * 1000));
  t.set({ topic: "chatRows", station: "ws/st" }, rows);
  // Another workspace's chats, newer than every one here: never found in `ws`.
  t.set({ topic: "chatRows", station: "ws2/far" }, Array.from({ length: 20 }, (_, i) => row(`far-${i}`, `Deploy release far ${i}`, now + i)));
  await t.host.settle();
  assert.equal(baseSql.all("SELECT name FROM sqlite_master WHERE name = 'chat_find_gram'").length, 0);

  const measured = async <T>(f: () => Promise<T> | T) => {
    read.rows = 0;
    read.bytes = 0;
    read.statements = 0;
    read.on = true;
    const v = await f();
    read.on = false;
    return { v, rows: read.rows, bytes: read.bytes, statements: read.statements };
  };
  let id = 0;
  const search = (query: string, exclude = "") =>
    measured(async () => {
      const u = ui();
      const sub = ++id;
      t.subscribe(sub, { topic: "chatSearch", scope: "ws", query, limit: 8, ...(exclude ? { exclude } : {}) });
      await t.read(u, sub);
      return u.value.items.map((x: J) => x.id) as string[];
    });
  const newest = (from: number, k: number) => Array.from({ length: k }, (_, i) => `d-${pad(from - i)}`);
  const deploy = await search("deploy", `d-${pad(n - 1)}`);
  // Newest first, the excluded one and the other workspace's left out.
  assert.deepEqual(deploy.v, newest(n - 2, 8));
  const recent = await search("");
  assert.deepEqual(recent.v, newest(n - 1, 8));
  const share = await measured(() => t.views.shareInRows("ws", "", 30)!.map((x: J) => x.id as string));
  assert.deepEqual(share.v, newest(n - 1, 30));
  // One titled so, the oldest: found, every page walked to it.
  const zebra = await search("zebra");
  assert.deepEqual(zebra.v, ["old"]);
  return { deploy, recent, share, zebra };
}

test("chat_find gram: Views fallback after SQLITE_FULL rollback reads chat by pages and stops early (1x vs 3x)", async () => {
  const one = await fallbackRun(1000);
  const three = await fallbackRun(3000);
  for (const k of ["deploy", "recent", "share"] as const) {
    console.log(`fallback ${k}: 1x rows=${one[k].rows} bytes=${one[k].bytes} statements=${one[k].statements}; 3x rows=${three[k].rows} bytes=${three[k].bytes} statements=${three[k].statements}`);
    assert.equal(three[k].rows, one[k].rows, `${k}: rows read the same at 3x`);
    assert.equal(three[k].statements, one[k].statements, `${k}: statements the same at 3x`);
    // (Each row's `ord`, its place in the station, may be a digit longer at 3x: a byte a row, not more rows.)
    assert.ok(three[k].bytes <= one[k].bytes + one[k].rows, `${k}: bytes read the same at 3x (${one[k].bytes} -> ${three[k].bytes})`);
    assert.ok(one[k].rows <= 64, `${k}: at most one page (${one[k].rows})`);
  }
  console.log(`fallback zebra (one hit, the oldest): 1x rows=${one.zebra.rows}; 3x rows=${three.zebra.rows}`);
});

// The `chat` fallback's VM steps on SQLite's WASM build (the statement kernel's meter): each page is sought in
// `chat_recent` from where the last ended, so a walk over chats sharing one `last_active` reads each row once (steps
// linear in the rows walked, never a page's worth again for each page), and the opened are read by `chat`'s key.
const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const wasmCapi = wasmCapiOf(sqlite3);

const fallbackMaker: ChatFindMaker = (r) => {
  const doc = JSON.parse(r.json ?? "{}") as { title?: string; session?: string };
  return {
    station: r.station,
    id: r.id,
    thread: r.thread,
    lastActive: r.lastActive,
    flags: 0,
    session: doc.session ?? "",
    agents: "",
    shared: "",
    title: String(doc.title ?? "").toLowerCase(),
    rest: "",
  };
};

function fallbackDb(n: number, at: (i: number) => number): { sql: WasmSql; meter: SqlMeter } {
  const meter = new SqlMeter();
  const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, wasmCapi, meter);
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  sql.exec("BEGIN");
  for (let i = 0; i < n; i++) {
    const id = `c-${String(i).padStart(5, "0")}`;
    sql.run("INSERT INTO chat (station, archived, id, ord, thread, session, last_active, json) VALUES ('ws/st', 0, ?, ?, NULL, ?, ?, ?)", [
      id,
      i,
      `s-${id}`,
      at(i),
      JSON.stringify({ id, session: `s-${id}`, title: `Deploy release ${i}` }),
    ]);
  }
  sql.exec("COMMIT");
  meter.table(true);
  return { sql, meter };
}

const stepsOf = (meter: SqlMeter, only?: (text: string) => boolean) =>
  meter.table(true).entries.filter((e) => only === undefined || only(e.text)).reduce((sum, e) => sum + e.steps, 0);

test("chat_find fallback: chats sharing one last_active are walked once each (steps linear, 1x vs 3x)", () => {
  const run = (n: number) => {
    const { sql, meter } = fallbackDb(n, () => 5000);
    // (no chat titled so: the walk goes to the end)
    const none = chatFindRankedFallback(sql, fallbackMaker, [{ address: "ws/st", name: "Studio" }], ["zebra"], "", 8, true, []);
    assert.equal(none.length, 0);
    const walked = stepsOf(meter);
    // (every one tied: the eight first by station, ord, id)
    const recent = chatFindRecentFallback(sql, fallbackMaker, ["ws/st"], "", 0, 8);
    assert.deepEqual(recent.map((h) => h.id), Array.from({ length: 8 }, (_, i) => `c-${String(i).padStart(5, "0")}`));
    return walked;
  };
  const one = run(1000);
  const three = run(3000);
  console.log(`fallback tie walk: 1x steps=${one}; 3x steps=${three} (${(three / one).toFixed(2)}x)`);
  assert.ok(three < one * 4, `steps grow linearly with the rows walked, not by their square (${one} -> ${three})`);
});

test("chat_find fallback: the opened are read by chat's primary key (steps the same at 1x and 3x)", () => {
  const run = (n: number) => {
    const { sql, meter } = fallbackDb(n, (i) => 1000 + i);
    // (the opened: one by id, one by session; the oldest two)
    const opened: [string, string][] = [["ws/st", "c-00000"], ["ws/st", "s-c-00001"]];
    const hits = chatFindRecentFallback(sql, fallbackMaker, ["ws/st"], "", 0, 8, opened);
    assert.deepEqual(hits.slice(0, 2).map((h) => h.id), ["c-00000", "c-00001"]);
    assert.equal(hits.length, 8);
    const pk = stepsOf(meter, (t) => t.includes("json_each"));
    return pk;
  };
  const one = run(1000);
  const three = run(3000);
  console.log(`fallback opened: 1x steps=${one}; 3x steps=${three}`);
  assert.equal(three, one, "the opened read by key: the same steps at 3x");
});
