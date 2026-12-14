import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  CHAT_FIND_HIDDEN,
  CHAT_FIND_KEPT_MOST,
  CHAT_FIND_LED,
  CHAT_FIND_PENDING,
  ChatFindState,
  type ChatFindMaker,
  ensureChatFind,
} from "../src/db/chat-find.ts";
import { migrate, ensureChatColumns } from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";

type Change = [id: string, at: number, title?: string, flags?: number, station?: string, rest?: string];
type Query = {
  key?: string;
  words?: string[];
  stations?: { address: string; name: string }[];
  opened?: [string, string][];
  exclude?: string;
  extra?: number;
  picker?: boolean;
  limit?: number;
  settled?: boolean;
};

const maker: ChatFindMaker = (r) => ({
  station: r.station, id: r.id, thread: r.thread, lastActive: r.lastActive,
  session: r.id, shared: "", agents: "", ...JSON.parse(r.json!),
});

// Use the real triggers, inline derivation and SQLite LIMIT. Compare all fields with a fresh state
// reading the same database. Count the index walks before the cold read and check old hits stay intact.
function fixture(t: TestContext, seed: Change[] = [["a", 50], ["b", 40], ["c", 30], ["d", 20]]) {
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  t.after(() => sql.close());
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  ensureChatFind(sql);
  const state = new ChatFindState();
  const all = sql.all.bind(sql);
  let walks = 0;
  sql.all = (stmt, params) => {
    if (stmt.includes("SELECT 1 FROM chat_find WHERE station IN") || stmt.includes("FROM chat_find_gram") || stmt.includes("INDEXED BY chat_find_recent")) walks++;
    return all(stmt, params);
  };
  const write = ([id, at, title = "hit", flags = 0, station = "s", rest = ""]: Change) => {
    sql.run(
      "INSERT INTO chat(station, archived, id, ord, session, last_active, json) VALUES (?, 0, ?, 1, ?, ?, ?) " +
        "ON CONFLICT(station, archived, id) DO UPDATE SET last_active = excluded.last_active, json = excluded.json",
      [station, id, id, at, JSON.stringify({ title, rest, flags })],
    );
  };
  const settle = (key = "ts/1/en/") => state.settle(sql, key, false, maker, (fn) => fn());
  const read = (engine: ChatFindState, q: Query) => engine.ranked(
    sql, q.key ?? "ts/1/en/", q.stations ?? [{ address: "s", name: "one" }, { address: "u", name: "two" }],
    q.words ?? ["hit"], q.exclude ?? "", q.limit ?? 3, q.picker ?? false, q.opened ?? [], q.extra ?? 0,
    undefined, undefined, q.settled ?? true,
  );
  seed.forEach(write);
  assert.equal(settle(), false);
  const before = (q: Query = {}) => {
    const old = read(state, q);
    const snapshot = structuredClone(old);
    return (path: "walk" | "reuse", after = q) => {
      walks = 0;
      const answer = read(state, after);
      const count = walks;
      assert.deepEqual(answer, read(new ChatFindState(), after));
      assert.deepEqual(old, snapshot);
      assert.deepEqual(read(state, after), answer);
      assert.equal(count === 0, path === "reuse", "ranked index walks: " + count);
      return answer.map((h) => [h.station, h.id].join("/"));
    };
  };
  return { sql, state, before, write, settle, read };
}

test("ranked reuses one complete answer after a new title hit above a long tail", (t) => {
  const { write, settle, before, state, sql } = fixture(t);
  for (let i = 0; i < 150; i++) write(["tail-" + i, -i, "", 0, "s", "hit"]);
  const part = state.makePart(sql, "ts/1/en/", 200, maker);
  assert.equal(part.more, false);
  state.noted(part.made, part.gone);
  assert.equal(settle(), false);
  const check = before();
  write(["tail-149", 60]);
  assert.equal(settle(), false);
  assert.deepEqual(check("reuse"), ["s/tail-149", "s/a", "s/b"]);
});

for (const [name, change] of [
  ["same id on another station", ["a", 60, "hit", 0, "u"]],
  ["promotion", ["c", 70]],
  ["unchanged rank with new text", ["b", 40, "hit again"]],
  ["below the limit", ["new", 1]],
  ["tie above the cut", ["z", 50]],
] satisfies [string, Change][]) {
  test("ranked single change: " + name, (t) => {
    const { write, settle, before } = fixture(t);
    const check = before();
    write(change);
    assert.equal(settle(), false);
    check("reuse");
  });
}

for (const [name, change, query] of [
  ["first falls out", ["a", 1], {}],
  ["title to body", ["a", 60, "", 0, "s", "hit"], {}],
  ["rename loses match", ["a", 60, "gone"], {}],
  ["pending", ["a", 60, "hit", CHAT_FIND_PENDING], {}],
  ["picker excludes led", ["a", 60, "hit", CHAT_FIND_LED], { picker: true }],
  ["hidden", ["a", 60, "hit", CHAT_FIND_HIDDEN], { extra: CHAT_FIND_HIDDEN }],
  ["opened takes precedence", ["z", 90], { opened: [["s", "d"]] }],
  ["boundary wins tie", ["aa", 30], {}],
  ["boundary loses tie", ["z", 30], {}],
  ["unfilled result", ["z", 80], { limit: 9 }],
  ["source not settled", ["z", 80], { settled: false }],
] satisfies [string, Change, Query][]) {
  test("ranked walks again: " + name, (t) => {
    const { write, settle, before } = fixture(t);
    const check = before(query);
    write(change);
    assert.equal(settle(), false);
    check("walk", { ...query, settled: true });
  });
}

test("ranked keeps SQLite's UTF-8 cut before JS sorting on the same station", (t) => {
  const { before, write, settle } = fixture(t, [["a", 50], ["b", 40], ["\ue000", 30], ["\ufffd", 30]]);
  const check = before();
  write(["𐀀", 30]);
  assert.equal(settle(), false);
  assert.deepEqual(check("walk"), ["s/a", "s/b", "s/\ue000"]);
});

test("ranked never merges deletions, repeated commits, truncated logs or an unfinished fill", (t) => {
  for (const what of ["delete", "twice", "batch", "truncated", "dirty", "reset", "other key", "not settled"]) {
    const { sql, state, write, settle, before } = fixture(t);
    const check = before();
    if (what === "delete") sql.run("DELETE FROM chat WHERE id = 'a'");
    else {
      if (what === "twice") {
        write(["e", 70]);
        assert.equal(settle(), false);
      }
      if (what === "batch") write(["x", 10]);
      if (what === "truncated") state.noted([], Array.from({ length: 520 }, (_, i) => ["u", "gone-" + i] as const));
      if (what === "dirty") {
        write(["a", 70]);
        for (let i = 0; i < 65; i++) write(["t" + i, 0, "miss"]);
      }
      if (what === "reset") state.reset();
      if (what !== "dirty") write(["e", 60]);
    }
    const key = what === "other key" ? "ts/1/zh/" : "ts/1/en/";
    const left = settle(key);
    assert.equal(left, what === "dirty");
    check("walk", { key, settled: !left && what !== "not settled" });
  }
});

test("ranked never mixes queries, database handles, permissions or separator-bearing names", (t) => {
  const { before, write, settle, state } = fixture(t);
  const other = fixture(t, [["other", 1]]);
  const first = before();
  assert.deepEqual(other.read(state, {}).map((h) => h.id), ["other"]);
  write(["z", 60]);
  assert.equal(settle(), false);
  first("walk");
  for (const q of [{ exclude: "z" }, { words: ["other"] }, { stations: [{ address: "u", name: "two" }] }]) before()("walk", q);
  // A delimiter-joined key would alias the two different sets of station and word boundaries.
  before({ stations: [{ address: "s", name: "one\u0002hit" }] })("walk", { stations: [{ address: "s\u0002one", name: "hit" }] });
  before({ words: ["h", "it"] })("walk", { words: ["h\u0002it"] });
});

for (const field of ["id", "station"]) {
  test("ranked promotion uncovers a UTF-8 tail by " + field, (t) => {
    // The SQL rest window is [a, E000, FFFD]. After a moves to the title window, U+10000
    // enters from beyond LIMIT and sorts before E000 in JS.
    const keys = ["a", "\ue000", "\ufffd", "𐀀"];
    const byId = field === "id";
    const body = keys.map((key): Change => [byId ? key : "x", 30, "", 0, byId ? "s" : key, "hit"]);
    const { before, write, settle, state, read } = fixture(t, [["head", 70], ...body]);
    const query = { stations: (byId ? ["s"] : ["s", ...keys]).map((address) => ({ address, name: "" })) };
    assert.deepEqual(read(state, query).map((h) => byId ? h.id : h.station), [byId ? "head" : "s", "a", "\ue000"]);
    const check = before(query);
    write(byId ? ["a", 30] : ["x", 30, "hit", 0, "a"]);
    assert.equal(settle(), false);
    assert.deepEqual(check("walk"), byId ? ["s/head", "s/a", "s/𐀀"] : ["s/head", "a/x", "𐀀/x"]);
  });
}

test("ranked reuses a promoted body match with common BMP station and chat keys", (t) => {
  const { before, write, settle } = fixture(t, [
    ["首页", 70], ["甲", 30, "", 0, "上海", "hit"], ["乙", 20, "", 0, "上海", "hit"], ["丙", 10, "", 0, "上海", "hit"],
  ]);
  const check = before({ stations: [{ address: "s", name: "杭州" }, { address: "上海", name: "上海" }] });
  write(["甲", 30, "hit", 0, "上海"]);
  assert.equal(settle(), false);
  assert.deepEqual(check("reuse"), ["s/首页", "上海/甲", "上海/乙"]);
});

// Answers kept are let go of oldest first asked first: one made again keeps its place.
test("ranked keeps CHAT_FIND_KEPT_MOST answers, letting the first asked go first", (t) => {
  const word = (i: number) => `x${i}y`;
  const seed: Change[] = [];
  for (let i = 0; i <= CHAT_FIND_KEPT_MOST + 1; i++) seed.push(["c" + i, 100 + i, word(i)]);
  const { sql, state, write, settle, read } = fixture(t, seed);
  const all = sql.all.bind(sql);
  let walks = 0;
  sql.all = (stmt, params) => {
    if (stmt.includes("FROM chat_find")) walks++;
    return all(stmt, params);
  };
  const ask = (i: number) => {
    walks = 0;
    const hits = read(state, { words: [word(i)] });
    assert.deepEqual(hits.map((h) => h.id), ["c" + i], word(i));
    return walks === 0 ? "kept" : "walked";
  };
  for (let i = 0; i < CHAT_FIND_KEPT_MOST; i++) assert.equal(ask(i), "walked");
  for (let i = 0; i < CHAT_FIND_KEPT_MOST; i++) assert.equal(ask(i), "kept");
  // The first asked is made again (its row moved): kept again in its place, the oldest still.
  write(["c0", 500, word(0)]);
  assert.equal(settle(), false);
  assert.equal(ask(0), "walked");
  assert.equal(ask(1), "kept");
  // One more lets go of the first asked, though it was the last made.
  assert.equal(ask(CHAT_FIND_KEPT_MOST), "walked");
  assert.equal(ask(1), "kept");
  assert.equal(ask(0), "walked");
  // And that one, kept anew, let go of the next oldest.
  assert.equal(ask(2), "kept");
  assert.equal(ask(1), "walked");
});
