// What the device's page of what it keeps reads (account.ts cacheUsage, `cache.usage`): each log's characters as
// `log_bytes` keeps them (schema.ts ensureLogBytes), never its rows summed. Held here to what summing the rows says,
// byte for byte, whichever writes them (this core, an older core's INSERT OR REPLACE without the triggers' knowing, an
// update in place) and however they go (a cut, a log forgotten, a chat forgotten, a transcript let go for room, a
// station forgotten); a database from before counted once, as it is first asked, never as it opens; each chat's title
// as its whole record makes it, read of the few fields it is made of.
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Data, dbName } from "../src/data.ts";
import * as format from "../src/format.ts";
import { SqlError, type Sql, type SqlRow, type SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { answers, apply, call, readsOf, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { base, session, started } from "./station-fixture.ts";
import { Core } from "../src/core.ts";
import { CLEARED_TABLES, CLEARED_TRIGGERS } from "../src/db/kept-cache.ts";
import { LOG_COUNT_CURSOR, LOG_CURSOR_TABLES, logCountCursorTriggers } from "../src/db/schema.ts";
import { MD_LAYOUT } from "../src/db/md-layout.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// A database that notes what is asked of it.
class Noted implements Sql {
  readonly inner: NodeSql;
  statements: string[] = [];
  /// What finds the disk full: a statement it matches fails as SQLite's would.
  full: RegExp | null = null;
  constructor(inner: NodeSql) {
    this.inner = inner;
  }
  #room(sql: string): void {
    if (this.full?.test(sql)) throw new SqlError("database or disk is full", "full");
  }
  exec(sql: string): void {
    this.statements.push(sql);
    this.#room(sql);
    this.inner.exec(sql);
  }
  run(sql: string, params?: readonly SqlValue[]): number {
    this.statements.push(sql);
    this.#room(sql);
    return this.inner.run(sql, params);
  }
  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    this.statements.push(sql);
    return this.inner.all(sql, params);
  }
  close(): void {}
}

function fresh(full: RegExp | null = null) {
  const host = new FakeHost();
  let noted: Noted | null = null;
  host.openDbHook = (name) => {
    if (noted === null) {
      const sql = new NodeSql(new DatabaseSync(":memory:"), true);
      host.sqls.set(name, sql);
      noted = new Noted(sql);
      noted.full = full;
    }
    return noted;
  };
  const runner = new Runner(host.time.clock);
  const owner = () => "s1";
  const open = async () => {
    const d = new Data(host, runner, { owner });
    await run(d.open(["s1"]));
    return d;
  };
  const sql = () => noted!;
  return { host, runner, open, sql };
}

/// What each chat keeps as summing its rows says it, its title as its whole record makes it: cacheUsage as it was before
/// the counts were kept.
function summed(sql: Sql): { station: string; thread: number; title: string | null; sessions: string[]; bytes: number }[] {
  const out = new Map<string, { station: string; thread: number; title: string | null; sessions: string[]; bytes: number }>();
  const of = (station: string, thread: number) => {
    const k = `${station}\0${thread}`;
    if (!out.has(k)) out.set(k, { station, thread, title: null, sessions: [], bytes: 0 });
    return out.get(k)!;
  };
  for (const r of sql.all("SELECT station, thread, sum(length(json)) FROM entry GROUP BY station, thread")) of(r[0] as string, r[1] as number).bytes += Number(r[2]);
  for (const r of sql.all("SELECT station, thread, sum(length(json)) FROM entry_preview GROUP BY station, thread")) of(r[0] as string, r[1] as number).bytes += Number(r[2]);
  const first = new Map<string, number>();
  for (const r of sql.all("SELECT station, session, thread FROM thread_member ORDER BY station, session, thread")) {
    of(r[0] as string, r[2] as number).sessions.push(r[1] as string);
    if (!first.has(`${r[0]}\0${r[1]}`)) first.set(`${r[0]}\0${r[1]}`, r[2] as number);
  }
  for (const r of sql.all("SELECT station, session, sum(length(json)) FROM transcript GROUP BY station, session")) {
    const thread = first.get(`${r[0]}\0${r[1]}`);
    if (thread !== undefined) of(r[0] as string, thread).bytes += Number(r[2]);
  }
  for (const row of out.values()) {
    const json = sql.all("SELECT json FROM thread WHERE station = ? AND id = ?", [row.station, row.thread])[0]?.[0];
    const view = json === undefined ? null : JSON.parse(json as string);
    row.title = view === null ? null : format.chatTitle(view);
  }
  return [...out.values()].filter((r) => r.bytes > 0).sort((a, b) => a.station.localeCompare(b.station) || a.thread - b.thread);
}

/// What cacheUsage says of each chat, as the call shows it (its title).
const counted = (data: Data) =>
  data.cacheUsage().map(({ view, ...r }) => ({ station: r.station, thread: r.thread, title: view === null ? null : format.chatTitle(view), sessions: r.sessions, bytes: r.bytes }))
    .sort((a, b) => a.station.localeCompare(b.station) || a.thread - b.thread);

/// `log_bytes` against its rows summed, log by log.
function sameAsRows(sql: Sql, label: string): void {
  const kept = sql.all("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id").map((r) => `${r[0]} ${r[1]} ${r[2]} ${r[3]}`);
  const rows = [
    ...sql.all("SELECT 'entry', station, thread, sum(length(json)) FROM entry GROUP BY station, thread"),
    ...sql.all("SELECT 'entry_preview', station, thread, sum(length(json)) FROM entry_preview GROUP BY station, thread"),
    ...sql.all("SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session"),
  ].map((r) => `${r[0]} ${r[1]} ${r[2]} ${r[3]}`).sort();
  assert.deepEqual(kept, rows, label);
}

const text = (n: number, c = "x") => c.repeat(n);

test("an_entry_batch_survives_when_the_preview_table_cannot_be_created", async () => {
  const create = /CREATE TABLE IF NOT EXISTS entry_preview\b/;
  const { open, sql, runner } = fresh(create);
  try {
    let data = await open();
    const db = sql();
    assert.equal(db.statements.filter((s) => create.test(s)).length, 1);
    assert.deepEqual(db.inner.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entry_preview'"), []);
    db.full = null;
    db.statements.length = 0;
    const plain = { kind: "message", text: "hello" };
    const source = "报告";
    const file = { name: "a.htm", path: "/a.htm", size: Buffer.byteLength(source), type: "text/html" };
    const other = { name: "b.htm", path: "/b.htm", size: 12 };
    const message = { kind: "message", authorKind: "agent", text: "files" };
    const report = { ...message, attachments: [{ ...file, inlinePreview: source }, { ...other, inlinePreview: [2, "forged"] }] };
    const entries = () => db.inner.all("SELECT n, json FROM entry WHERE station = 'w/a' AND thread = 8 ORDER BY n");
    data.putItems("entry", "w/a", "8", [[1, plain], [2, report]]);
    await run(data.written);
    assert.deepEqual({ rows: entries(), previewWrites: db.statements.filter((s) => /INTO entry_preview\b/.test(s)) }, {
      rows: [[1, JSON.stringify(plain)], [2, JSON.stringify({ ...message, attachments: [file, other] })]],
      previewWrites: [],
    });

    data = await open();
    data.putItems("entry", "w/a", "8", [[2, report]]);
    await run(data.written);
    const marked = { ...file, inlinePreview: [2, hash("sha256", source)] };
    assert.deepEqual(entries(), [[1, JSON.stringify(plain)], [2, JSON.stringify({ ...message, attachments: [marked, other] })]]);
    const previews = () => db.inner.all("SELECT n, json FROM entry_preview WHERE station = 'w/a' AND thread = 8");
    assert.deepEqual(previews(), [[2, JSON.stringify({ 0: source })]]);
    data.putItems("entry", "w/a", "8", [[2, plain]]);
    await run(data.written);
    assert.deepEqual(previews(), []);
  } finally {
    runner.shutdown();
  }
});

test("what_each_chat_keeps_is_counted_as_its_rows_are_written_and_go_byte_for_byte", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  data.putThread("w/a", { id: 7, title: "大视频", sessions: [{ session: "k1" }, { session: "k2" }] });
  data.putThread("w/a", { id: 8, autoTitle: "另一个", sessions: [{ session: "k2" }] });
  data.putThread("w/b", { id: 7, surface: "slack", channel: "C1", firstText: "<@U1> 帮我看看 这个", sessions: [{ session: "k1" }] });
  data.putItems("entry", "w/a", "7", [[1, { text: text(100) }], [2, { text: "多字节的字" }]]);
  data.putItems("entry", "w/a", "8", [[1, { text: "other" }]]);
  data.putItems("entry", "w/b", "7", [[1, { text: text(40, "y") }]]);
  data.putItems("transcript", "w/a", "k1", [[0, { a: text(50, "z") }], [1, { a: "b" }]]);
  data.putItems("transcript", "w/a", "k2", [[0, { a: "k2" }]]);
  data.putItems("transcript", "w/b", "k1", [[0, { a: "其他 station" }]]);
  await flush();
  // Counted as first asked.
  await run(data.logsCounted());
  assert.deepEqual(counted(data), summed(sql()), "first asked");
  sameAsRows(sql(), "first asked");
  const report = (inlinePreview: string) => ({
    kind: "message", authorKind: "agent",
    attachments: [{ name: "a.htm", path: "/a.htm", size: Buffer.byteLength(inlinePreview), inlinePreview }],
  });
  const steps: [string, () => void][] = [
    ["two versions at one number", () => data.putItems("entry", "w/a", "8", [[1, report("旧")], [1, report("新")]])],
    ["only the final original remains", () => assert.deepEqual(sql().inner.all("SELECT json FROM entry_preview"), [[JSON.stringify({ 0: "新" })]])],
    ["import over a held entry and twice at a new number", () => data.of("w/a")!.putLog("entry", "w/a", "8", [[1, report("改")], [3, report("初")], [3, report("末")]], null, true)],
    ["the held original and the last new original remain", () => assert.deepEqual(sql().inner.all("SELECT n, json FROM entry_preview WHERE station = 'w/a' AND thread = 8 ORDER BY n"), [[1, JSON.stringify({ 0: "新" })], [3, JSON.stringify({ 0: "末" })]])],
    ["another station's original", () => data.putItems("entry", "w/b", "7", [[1, report("other")]])],
    ["an original to replace", () => data.putItems("entry", "w/a", "7", [[2, report("test")]])],
    // (put again: INSERT OR REPLACE, which deletes the row it replaces firing no delete trigger)
    ["an entry put again, longer", () => data.putItems("entry", "w/a", "7", [[1, { text: text(300) }]])],
    ["an entry put again, shorter", () => data.putItems("entry", "w/a", "7", [[2, { text: "短" }]])],
    ["new entries", () => data.putItems("entry", "w/a", "7", [[3, { text: "三" }], [4, { text: "四" }]])],
    ["a transcript written anew from before its end: cut there", () => data.putItems("transcript", "w/a", "k1", [[1, { a: text(9) }]], 1)],
    ["an original beyond the cut", () => data.putItems("entry", "w/a", "7", [[4, report("cut")]])],
    ["entries cut", () => data.putItems("entry", "w/a", "7", [], 2)],
    ["an older core's INSERT OR REPLACE", () => sql().inner.run("INSERT OR REPLACE INTO entry (station, thread, n, json) VALUES ('w/a', 8, 1, ?)", [JSON.stringify({ text: text(77) })])],
    ["an older core's plain insert", () => sql().inner.run("INSERT INTO entry (station, thread, n, json) VALUES ('w/a', 8, 2, ?)", [JSON.stringify({ text: "older" })])],
    ["a row changed in place", () => sql().inner.run("UPDATE transcript SET json = ? WHERE station = 'w/a' AND session = 'k2' AND i = 0", [JSON.stringify({ a: text(123) })])],
    ["a row moved to another log in place", () => sql().inner.run("UPDATE entry SET thread = 9 WHERE station = 'w/a' AND thread = 8 AND n = 2")],
    ["a log forgotten", () => data.forgetLog("entry", "w/b", "7")],
    ["a transcript forgotten", () => data.forgetLog("transcript", "w/a", "k2")],
    ["a transcript let go for room", () => (data as J).of("w/b").evict("w/b", "k1")],
    ["an original in the forgotten chat", () => data.putItems("entry", "w/a", "7", [[2, report("test")]])],
    ["a chat forgotten", () => data.forgetChat("w/a", 7)],
    ["written again after", () => data.putItems("entry", "w/a", "7", [[1, { text: "回来了" }]])],
    ["a station forgotten", () => (data as J).of("w/b").forgetStation("w/b")],
  ];
  for (const [label, step] of steps) {
    step();
    await flush();
    sameAsRows(sql(), label);
    assert.deepEqual(counted(data), summed(sql()), label);
  }
  // Read of what is counted: no row of a log summed.
  sql().statements.length = 0;
  counted(data);
  assert.deepEqual(sql().statements.filter((s) => /\bFROM (entry|entry_preview|transcript)\b/.test(s)), [], "no log's rows read");
  runner.shutdown();
});

test("a_database_from_before_the_counts_is_counted_once_as_it_is_first_asked_and_never_as_it_opens", async () => {
  const { open, sql, runner } = fresh();
  let data = await open();
  for (const st of ["w/a", "w/b", "w/c"]) {
    data.putThread(st, { id: 1, title: `t ${st}`, sessions: [{ session: "k" }] });
    data.putItems("entry", st, "1", Array.from({ length: 20 }, (_, i) => [i + 1, { text: text(i * 10) }]));
    data.putItems("transcript", st, "k", Array.from({ length: 5 }, (_, i) => [i, { a: text(i * 50) }]));
  }
  await flush();
  await run(data.written);
  // A core from before: no counts, no triggers; it goes on writing.
  const raw = sql().inner;
  for (const r of raw.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'log_bytes_%'")) raw.exec(`DROP TRIGGER ${r[0]}`);
  raw.exec("DROP TABLE log_bytes; DROP TABLE log_bytes_done");
  raw.run("INSERT OR REPLACE INTO entry (station, thread, n, json) VALUES ('w/a', 1, 1, ?)", [JSON.stringify({ text: text(999) })]);
  raw.run("DELETE FROM transcript WHERE station = 'w/b'");
  // Opened by this core: the triggers made again, nothing counted.
  sql().statements.length = 0;
  data = await open();
  assert.deepEqual(sql().statements.filter((s) => /length\(json\)\)|\bFROM (entry|transcript)\b/.test(s) && !/CREATE TRIGGER/.test(s)), [], "nothing of the logs read as it opens");
  assert.equal(raw.all("SELECT count(*) FROM log_bytes")[0]![0], 0);
  // First asked: counted a part of a station at a time (what is written meanwhile counted by the triggers).
  const counting = run(data.logsCounted());
  await new Promise<void>((r) => setImmediate(r));
  data.putItems("entry", "w/c", "1", [[99, { text: "between the steps" }]]);
  await counting;
  await flush();
  sameAsRows(sql(), "counted");
  assert.deepEqual(counted(data), summed(sql()));
  // A core started anew on it: read of what is counted.
  await run(data.written);
  data = await open();
  sql().statements.length = 0;
  const read = counted(data);
  assert.deepEqual(sql().statements.filter((s) => /\bFROM (entry|transcript)\b/.test(s)), [], "counted already: no log's rows read");
  assert.deepEqual(read, summed(sql()));
  // A trigger another core put in its place (or took away): every count let go, counted anew as first asked.
  raw.exec("DROP TRIGGER log_bytes_entry_put");
  raw.run("INSERT INTO entry (station, thread, n, json) VALUES ('w/b', 1, 500, ?)", [JSON.stringify({ text: "uncounted" })]);
  data = await open();
  assert.equal(raw.all("SELECT count(*) FROM log_bytes_done")[0]![0], 0);
  await run(data.logsCounted());
  assert.deepEqual(counted(data), summed(sql()));
  sameAsRows(sql(), "counted anew");
  runner.shutdown();
});

test("each_chat_is_called_as_its_whole_record_calls_it_read_of_its_titles_fields_in_one_statement", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  const records: J[] = [
    { id: 1, title: "人起的名字", autoTitle: "agent 起的" },
    { id: 2, title: "   ", autoTitle: "agent 起的" },
    { id: 3, surface: "chat", channel: "CHAT", firstText: "不用它" },
    { id: 4, surface: "slack", channel: "C0OPS", firstText: "<@U123> \n\n  第一  行 \n第二行", channelName: "ops" },
    { id: 5, surface: "slack", channel: "C0OPS", channelName: "ops" },
    { id: 6, surface: "feishu:x", channel: "oc_abc", channelName: "飞书群" },
    { id: 7, surface: "slack", channel: "D0DM" },
    { id: 8, surface: "slack", channel: "C0OPS", title: 42, autoTitle: { not: "text" }, firstText: ["no"] },
    { id: 9, sessions: [{ session: "k9" }], extra: text(5000) },
  ];
  for (const r of records) data.putThread("w/a", r);
  for (const r of [...records, { id: 10 }]) data.putItems("entry", "w/a", String(r.id), [[1, { text: "x" }]]);
  await flush();
  await run(data.logsCounted());
  const before = sql().statements.length;
  assert.deepEqual(counted(data), summed(sql()));
  const titled = sql().statements.slice(before).filter((s) => /\bFROM json_each\(\?\) AS k JOIN thread\b/.test(s));
  assert.equal(titled.length, 1, "one statement for every chat's title");
  assert.deepEqual(counted(data).map((r) => r.title), [...records.map((r) => format.chatTitle(r)), null]);
  runner.shutdown();
});

test("what_goes_before_a_database_from_before_is_counted_and_what_comes_while_it_is_counted_are_counted_right", async () => {
  const { open, sql, runner } = fresh();
  let data = await open();
  for (const st of ["w/a", "w/dead", "w/gone"]) {
    data.putThread(st, { id: 1, title: `t ${st}`, sessions: [{ session: "k" }] });
    data.putItems("entry", st, "1", Array.from({ length: 10 }, (_, i) => [i + 1, { text: text(i * 30) }]));
    data.putItems("transcript", st, "k", [[0, { a: text(400) }]]);
  }
  await flush();
  await run(data.written);
  // A core from before wrote it: no counts, no triggers.
  const raw = sql().inner;
  for (const r of raw.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'log_bytes_%'")) raw.exec(`DROP TRIGGER ${r[0]}`);
  raw.exec("DROP TABLE log_bytes; DROP TABLE log_bytes_done");
  data = await open();
  // Before it is first counted, every log of two stations goes: a chat forgotten, a station forgotten.
  data.forgetChat("w/dead", 1);
  (data as J).of("w/gone").forgetStation("w/gone");
  await flush();
  assert.equal(raw.all("SELECT count(*) FROM log_bytes")[0]![0], 0, "nothing counted of what was not counted");
  // Counted a step at a time; a station first written meanwhile, and one counted already written again.
  const again = run(data.logsCounted());
  await new Promise<void>((r) => setImmediate(r));
  data.putItems("entry", "w/new", "3", [[1, { text: "第一次" }]]);
  data.putItems("entry", "w/a", "1", [[1, { text: text(900) }]]);
  await again;
  await flush();
  sameAsRows(sql(), "counted");
  // Written again after: from nothing.
  data.putItems("entry", "w/dead", "1", [[1, { text: text(5000) }]]);
  data.putItems("entry", "w/gone", "1", [[1, { text: "回来" }]]);
  data.putItems("entry", "w/new", "3", [[2, { text: "第二次" }]]);
  await flush();
  sameAsRows(sql(), "written after");
  assert.deepEqual(counted(data), summed(sql()));
  runner.shutdown();
});

test("a_database_from_before_counted_with_the_disk_full_is_read_of_what_is_counted_never_of_its_rows_and_its_counting_ends", async () => {
  const { open, sql, runner } = fresh();
  let data = await open();
  for (const st of ["w/a", "w/b"]) {
    data.putThread(st, { id: 1, title: `t ${st}`, sessions: [{ session: "k" }] });
    data.putItems("entry", st, "1", Array.from({ length: 5 }, (_, i) => [i + 1, { text: text(i * 40) }]));
    data.putItems("transcript", st, "k", [[0, { a: text(300) }]]);
  }
  await flush();
  await run(data.written);
  const raw = sql().inner;
  const before = () => {
    for (const r of raw.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'log_bytes_%'")) raw.exec(`DROP TRIGGER ${r[0]}`);
    raw.exec("DROP TABLE log_bytes; DROP TABLE log_bytes_done");
  };
  const counted0 = () => Number(raw.all("SELECT count(*) FROM log_bytes_done")[0]![0]);
  // (what is not counted is read as nothing, never of its rows: a log's rows summed read every page of it)
  const uncounted = () => {
    const from = sql().statements.length;
    const usage = counted(data);
    assert.deepEqual(sql().statements.slice(from).filter((s) => /\bFROM (entry|transcript)\b/.test(s)), [], "no log read of its rows");
    assert.deepEqual(usage.filter((r) => r.bytes !== 0), [], "nothing counted");
  };
  // No room for a count as it is written: the step fails, its task let go of, and each chat is read of what is counted.
  before();
  data = await open();
  sql().full = /^INSERT INTO log_bytes\b/;
  await run(data.logsCounted());
  assert.equal(counted0(), 0);
  uncounted();
  await flush();
  // A step written, no room as it is committed: none of it is counted, the task let go of, and each chat is still read
  // of its rows.
  sql().full = null;
  before();
  data = await open();
  sql().full = /^COMMIT\b/;
  await run(data.logsCounted());
  await flush();
  assert.equal(counted0(), 0, "nothing committed");
  uncounted();
  // Room again: counted as asked again, and read of the counts.
  sql().full = null;
  data.putItems("entry", "w/a", "1", [[9, { text: "又有空间" }]]);
  await flush();
  await run(data.logsCounted());
  await flush();
  sameAsRows(sql(), "counted with room again");
  assert.deepEqual(counted(data), summed(sql()));
  runner.shutdown();
});

/// A chat's page open while what is kept of it goes (`cache.clear`, `cache.clearAll`): read again from its station as
/// it shows, never left blank at its end (Pion `cc_calls_cache.pion` `page_thread_changed`, `chat_pages`).
for (const [what, params] of [["cache.clear", { station: "ws/st", thread: 7 }], ["cache.clearAll", {}]] as const) {
  test(`an_open_chat_is_read_again_from_its_station_after_${what.replace(".", "_")}`, async () => {
    const { host, core } = await started();
    const ui = core.connect();
    const values = new Map();
    subscribe(core, ui, 1, { topic: "thread", station: "ws/st", thread: 7 });
    await host.settle();
    apply(host, values);
    assert.deepEqual(v(values, 1).entries.map((e: { n: number }) => e.n), [1, 2, 3]);
    const asked = () => host.requests.flatMap(readsOf).filter((url) => url.includes("/admin/api/threads/7/entries")).length;
    const before = asked();
    call(core, ui, 2, what, params);
    await host.settle();
    await host.time.pass(1000);
    const emitted = host.takeEmitted();
    assert.deepEqual(answers(emitted, 2), { id: 2, ok: null }, `${what} answered`);
    host.emitted.push(...emitted);
    apply(host, values);
    assert.ok(asked() > before, "read again from its station");
    assert.deepEqual(v(values, 1).entries.map((e: { n: number }) => e.n), [1, 2, 3], "shown again");
    core.close();
  });
}

/// Every table of a database, row by row (each row's JSON, sorted), and its triggers' text, but what the register keeps
/// of its tasks (`meta` `task …`: when the room is given back is the executor's).
function dumpAll(sql: Sql): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name] of sql.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
    const rows = sql.all(`SELECT * FROM "${name as string}"`).map((r) => JSON.stringify(r));
    out[name as string] = (name === "meta" ? rows.filter((r) => !r.startsWith('["task ')) : rows).sort();
  }
  out["(triggers)"] = sql.all("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").map((r) => JSON.stringify(r));
  return out;
}

/// Chats of two stations as a device keeps them: entries (an edit, an original shown small), letters, their sessions'
/// transcripts, what their sessions show small, the trees read for them; `loose`: what no chat's `forgetChat` reaches
/// too (a session no chat lists, a chat of letters alone, a tree read for an agent no chat has).
async function seedKept(data: Data, loose: boolean): Promise<void> {
  const report = (n: number) => ({ kind: "message", authorKind: "agent", text: `第 ${n} 条 https://x.dev/${n}`, attachments: [{ name: "a.htm", path: "/a.htm", size: 6, inlinePreview: "报告" }] });
  for (const station of ["w/a", "w/b"]) {
    for (let th = 1; th <= 4; th++) {
      data.putThread(station, { id: th, title: `对话 ${th}`, sessions: [{ session: `k${th}` }, { session: `k${th + 1}` }] });
      data.putItems("entry", station, String(th), [[1, { kind: "message", text: text(40 * th) }], [2, report(2)], [3, { kind: "edit", target: 1, text: "改了" }]]);
      data.putItems("letter", station, String(th), [[1, { kind: "letter", text: "信" }]]);
      data.putItems("transcript", station, `k${th}`, [[0, { a: text(30 * th, "z") }], [1, { a: "b" }]]);
      data.keepFile(station, `k${th}`, `p${th}.png`, "thumb", "image/png", text(64, "Q"));
      const store = data.mdStore(station, `t:${th}`)!;
      store.put(`${station}-t${th}`, JSON.stringify([["p", `树 ${th}`]]));
      data.mdStore(station, `s:k${th}`)!.put(`${station}-s${th}`, JSON.stringify([["p", "会话"]]));
    }
    if (loose) {
      data.putItems("transcript", station, "orphan", [[0, { a: "没有对话列出的会话" }]]);
      data.putItems("letter", station, "9", [[1, { kind: "letter", text: "只有信" }]]);
      data.keepFile(station, "orphan", "o.png", "thumb", "image/png", text(10, "O"));
      data.mdStore(station, "s:none")!.put(`${station}-none`, JSON.stringify([["p", "无主"]]));
    }
  }
  data.flushMd();
  await run(data.written);
  await run(data.logsCounted());
  await flush();
}

/// `Data.clearAllKept` let every database go of, none failing.
function allLetGo(done: ReturnType<Data["clearAllKept"]>): void {
  assert.equal(done.failed, null);
  assert.equal(done.any, true);
}

/// The chats `forgetChat` is called for: each of a session, of entries, of letters.
const chatsOf = (sql: Sql) => sql.all("SELECT station, thread FROM thread_member UNION SELECT station, thread FROM entry UNION SELECT station, thread FROM letter").map((r) => [r[0] as string, Number(r[1])] as const);

test("every_chat_let_go_of_at_once_leaves_what_forgetting_each_chat_leaves_table_by_table_trigger_by_trigger_count_by_count", async () => {
  const each = fresh();
  const all = fresh();
  const a = await each.open();
  const b = await all.open();
  await seedKept(a, false);
  await seedKept(b, false);
  const made = dumpAll(all.sql());
  assert.deepEqual(made, dumpAll(each.sql()), "made alike");
  for (const t of ["entry", "letter", "transcript", "entry_preview", "said", "entry_thing", "file_kept", "md_kept", "log_bytes"]) assert.ok(made[t]!.length > 0, `${t} holds rows`);
  assert.ok(counted(b).length > 0);
  for (const [station, thread] of chatsOf(each.sql())) a.forgetChat(station, thread);
  await run(a.written);
  all.sql().statements.length = 0;
  allLetGo(b.clearAllKept());
  await flush();
  assert.deepEqual(dumpAll(all.sql()), dumpAll(each.sql()), "as forgetting each chat");
  // (the tables emptied whole: no DELETE of a row of theirs, no trigger of theirs left to fire)
  const statements = all.sql().statements;
  for (const t of ["entry", "letter", "transcript", "entry_preview", "said", "entry_thing", "file_kept", "md_kept"]) {
    assert.ok(statements.includes(`DELETE FROM ${t}`), `${t} emptied whole`);
    assert.deepEqual(statements.filter((s) => new RegExp(`^DELETE FROM ${t} WHERE`).test(s)), [], `${t} not row by row`);
  }
  // What was held of it in memory goes with it: nothing counted, read or shown of a chat any more.
  assert.deepEqual(counted(b), []);
  assert.equal(b.logRange("entry", "w/a", "1", 1, 10).size, 0);
  assert.equal(b.keptFile("w/a", "k1", "p1.png", "thumb"), null);
  assert.equal(b.mdStore("w/a", "t:1")!.get("w/a-t1"), null);
  // Counted whole from now on: what comes is counted as it is written, never counted again.
  b.putItems("entry", "w/a", "1", [[1, { text: "回来了" }]]);
  await flush();
  assert.deepEqual(counted(b).map((c) => [c.station, c.thread, c.bytes]), [["w/a", 1, JSON.stringify({ text: "回来了" }).length]]);
  sameAsRows(all.sql(), "written again after");
  each.runner.shutdown();
  all.runner.shutdown();
});

test("what_no_chat_reaches_goes_too_an_agent_no_chat_lists_a_chat_of_letters_alone_and_what_else_is_kept_stays", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  await seedKept(data, true);
  const CLEARED = ["entry", "letter", "transcript", "said", "entry_preview", "entry_thing", "file_kept", "md_kept"];
  const before = dumpAll(sql());
  assert.ok(before.transcript!.some((r) => r.includes('"orphan"')) && before.letter!.some((r) => r.includes(',9,')));
  allLetGo(data.clearAllKept());
  await flush();
  const after = dumpAll(sql());
  for (const t of CLEARED) assert.deepEqual(after[t], [], `${t} empty`);
  assert.deepEqual(after.log_bytes!.filter((r) => /^\["(entry|transcript|entry_preview|md_kept)"/.test(r)), [], "their counts gone");
  assert.deepEqual(after.log_bytes_done, ['["entry",""]', '["entry_preview",""]', '["md_kept",""]', '["transcript",""]'], "each counted whole");
  // (the chats' rows, their sessions, drafts and the rest as they were)
  for (const t of Object.keys(before)) {
    if (CLEARED.includes(t) || t === "log_bytes" || t === "log_bytes_done" || t === "(triggers)") continue;
    assert.deepEqual(after[t], before[t], `${t} kept`);
  }
  assert.deepEqual(after["(triggers)"], before["(triggers)"], "every trigger made again as it was");
  runner.shutdown();
});

test("every_chat_let_go_of_with_the_disk_full_midway_keeps_the_database_and_what_is_held_as_they_were_and_says_so", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  await seedKept(data, true);
  const before = dumpAll(sql());
  const usage = counted(data);
  const held = data.logRange("entry", "w/a", "1", 1, 10);
  sql().full = /^DELETE FROM md_kept$/;
  const done = data.clearAllKept();
  assert.equal(done.any, false);
  assert.equal(done.failed?.kind, "full");
  sql().full = null;
  assert.deepEqual(dumpAll(sql()), before, "nothing of it written, every trigger as it was");
  assert.deepEqual(counted(data), usage, "counted as before");
  assert.deepEqual([...data.logRange("entry", "w/a", "1", 1, 10)], [...held], "read as before");
  assert.notEqual(data.keptFile("w/a", "k1", "p1.png", "thumb"), null);
  // And then it can be, whole.
  allLetGo(data.clearAllKept());
  assert.deepEqual(counted(data), []);
  runner.shutdown();
});

test("the_call_answers_storage_error_where_the_disk_is_full_and_unauthenticated_signed_out", async () => {
  const full = { re: null as RegExp | null };
  const { host, core } = await started(undefined, 0, undefined, (s) => {
    s.host.openDbHook = (name) => {
      const inner = new NodeSql(new DatabaseSync(":memory:"), true);
      s.host.sqls.set(name, inner);
      const noted = new Noted(inner);
      Object.defineProperty(noted, "full", { get: () => full.re });
      return noted;
    };
  });
  const ui = core.connect();
  full.re = /^DELETE FROM entry$/;
  call(core, ui, 1, "cache.clearAll", {});
  await host.settle();
  assert.equal((answers(host.takeEmitted(), 1)?.error as { code: string } | undefined)?.code, "storage_error");
  full.re = null;
  assert.ok(core.inner.data.logRange("entry", "ws/st", "7", 1, 3).size > 0, "kept as it was");
  call(core, ui, 2, "cache.clearAll", {});
  await host.settle();
  assert.deepEqual(answers(host.takeEmitted(), 2), { id: 2, ok: null });
  assert.equal(core.inner.data.logRange("entry", "ws/st", "7", 1, 3).size, 0);
  core.close();
  // Nobody signed in: refused, as the Pion core refuses it (`cache_signed_in`).
  const alone = new FakeHost();
  const out = await Core.create(alone, { clock: alone.time.clock, sample: 0 });
  const ui2 = out.connect();
  call(out, ui2, 3, "cache.clearAll", {});
  await alone.settle();
  assert.deepEqual(answers(alone.takeEmitted(), 3), { id: 3, error: { code: "unauthenticated", message: "account not signed in" } });
  out.close();
});

test("the_triggers_every_chat_is_let_go_of_around_are_those_an_open_makes_and_one_it_does_not_know_lets_go_a_chat_at_a_time", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  await seedKept(data, true);
  // (and those counting a station in parts, as they stand while one is)
  sql().inner.exec(LOG_COUNT_CURSOR);
  for (const [table] of LOG_CURSOR_TABLES) for (const [, statement] of logCountCursorTriggers(table)) sql().inner.exec(statement);
  const on = sql().all(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${CLEARED_TABLES.map(() => "?").join(", ")})`, [...CLEARED_TABLES]).map((r) => r[0] as string).sort();
  assert.deepEqual(on, [...CLEARED_TRIGGERS].sort(), "every trigger an open makes on them, and none other, known");
  // Counting in parts let go of with them: every table counted whole.
  allLetGo(data.clearAllKept());
  assert.deepEqual(sql().all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'pc_log_count_%'"), []);
  assert.deepEqual(sql().all("SELECT * FROM pc_log_count"), []);
  runner.shutdown();
});

/// A database whose trees are being copied (`md.copy`, its triggers on md_kept and their copy `md_kept_v2`), seeded with
/// what no chat reaches too: one trigger on the tables not known.
async function copying(full: RegExp | null = null) {
  const f = fresh(full);
  const data = await f.open();
  await seedKept(data, true);
  f.sql().inner.exec(MD_LAYOUT.MD_START);
  f.sql().inner.exec("INSERT INTO md_kept_v2 SELECT * FROM md_kept");
  return { ...f, data };
}

test("a_trigger_not_known_empties_every_table_in_one_transaction_with_every_trigger_standing_what_no_chat_reaches_too", async () => {
  const { data, sql, runner } = await copying();
  const before = dumpAll(sql());
  assert.ok(before.transcript!.some((r) => r.includes('"orphan"')) && before.md_kept!.some((r) => r.includes('"s:none"')));
  sql().statements.length = 0;
  allLetGo(data.clearAllKept());
  const after = dumpAll(sql());
  for (const t of CLEARED_TABLES) assert.deepEqual(after[t], [], `${t} empty`);
  assert.deepEqual(after.md_kept_v2, [], "the copy kept level");
  assert.deepEqual(after["(triggers)"], before["(triggers)"], "no trigger dropped or made");
  const statements = sql().statements;
  assert.ok(!statements.some((q) => /^DROP TRIGGER/.test(q)), "no trigger dropped");
  for (const t of CLEARED_TABLES) assert.ok(statements.includes(`DELETE FROM ${t}`), `${t} emptied in one statement`);
  assert.deepEqual(statements.filter((q) => /^DELETE FROM (entry|letter|transcript|file_kept|md_kept) WHERE/.test(q)), [], "never a chat at a time");
  // (its counts kept by its triggers as each row went: what they say is what the rows say)
  sameAsRows(sql(), "counted by the triggers");
  assert.deepEqual(counted(data), []);
  // (what else is kept, as it was)
  for (const t of Object.keys(before)) {
    if (CLEARED_TABLES.includes(t) || ["md_kept_v2", "log_bytes", "(triggers)"].includes(t)) continue;
    assert.deepEqual(after[t], before[t], `${t} kept`);
  }
  runner.shutdown();
});

test("a_trigger_not_known_and_the_disk_full_midway_keeps_the_database_and_what_is_held_as_they_were", async () => {
  const { data, sql, runner } = await copying();
  const before = dumpAll(sql());
  const usage = counted(data);
  const held = data.logRange("entry", "w/a", "1", 1, 10);
  sql().full = /^DELETE FROM md_kept$/;
  const done = data.clearAllKept();
  assert.equal(done.any, false);
  assert.equal(done.failed?.kind, "full");
  sql().full = null;
  assert.deepEqual(dumpAll(sql()), before, "nothing of it written");
  assert.deepEqual(counted(data), usage, "counted as before");
  assert.deepEqual([...data.logRange("entry", "w/a", "1", 1, 10)], [...held], "read as before");
  assert.equal(data.mdStore("w/a", "t:1")!.get("w/a-t1") !== null, true, "the trees read as before");
  runner.shutdown();
});

test("a_tree_waiting_to_be_written_is_never_written_back_after_every_chat_is_let_go_of_whichever_way", async () => {
  for (const unknown of [false, true]) {
    const f = unknown ? await copying() : await (async () => {
      const g = fresh();
      const data = await g.open();
      await seedKept(data, true);
      return { ...g, data };
    })();
    // (put, not written yet: `flushMd` writes it as the page's turn ends)
    f.data.mdStore("w/a", "t:1")!.put("w/a-late", JSON.stringify([["p", "晚到的树"]]));
    assert.equal(f.data.clearAllKept().any, true);
    f.data.flushMd();
    await run(f.data.written);
    assert.deepEqual(f.sql().all("SELECT key FROM md_kept"), [], `nothing written back (${unknown ? "a trigger not known" : "whole"})`);
    if (unknown) assert.deepEqual(f.sql().all("SELECT key FROM md_kept_v2"), []);
    f.runner.shutdown();
  }
});

test("one_database_of_two_that_cannot_be_written_keeps_what_it_keeps_and_the_other_is_let_go_of_all_the_same", async () => {
  const host = new FakeHost();
  const noted = new Map<string, Noted>();
  host.openDbHook = (name) => {
    const sql = new NodeSql(new DatabaseSync(":memory:"), true);
    host.sqls.set(name, sql);
    const n = new Noted(sql);
    noted.set(name, n);
    return n;
  };
  const runner = new Runner(host.time.clock);
  // (two accounts, a workspace each)
  const data = new Data(host, runner, { owner: (workspace: string) => (workspace === "w" ? "s1" : "s2") });
  await run(data.open(["s1", "s2"]));
  for (const station of ["w/a", "v/a"]) {
    data.putThread(station, { id: 1, title: "对话", sessions: [{ session: "k1" }] });
    data.putItems("entry", station, "1", [[1, { kind: "message", text: "一" }], [2, { kind: "message", text: "二" }]]);
    data.putItems("transcript", station, "k1", [[0, { a: "b" }]]);
  }
  await run(data.written);
  await flush();
  const second = noted.get(dbName("s2"));
  const kept = dumpAll(second!);
  second!.full = /^DELETE FROM entry$/;
  const done = data.clearAllKept();
  second!.full = null;
  assert.equal(done.failed?.kind, "full");
  assert.equal(done.any, true);
  assert.equal(done.cleared("w/a"), true, "the first let go of");
  assert.equal(done.cleared("v/a"), false, "the second rolled back: its pages keep what they show");
  assert.equal(data.logRange("entry", "w/a", "1", 1, 10).size, 0);
  assert.equal(data.logRange("entry", "v/a", "1", 1, 10).size, 2);
  assert.deepEqual(dumpAll(second!), kept, "the second as it was");
  runner.shutdown();
});

/// An agent's transcript shown (`live`, its history page) while what is kept of it goes (`cache.clear` of its chat,
/// `cache.clearAll`): begun again at its latest page, read from its station, never left on nothing (Pion
/// `cc_topics_live.pion` `live_forgotten`).
for (const [what, params] of [["cache.clear", { station: "ws/st", thread: 7 }], ["cache.clearAll", {}]] as const) {
  test(`an_open_transcript_is_read_again_from_its_station_after_${what.replace(".", "_")}`, async () => {
    const b = base();
    const s1 = { ...session("k1"), transcriptLength: 2 };
    b["GET /sessions"] = [s1];
    b["GET /sessions/k1"] = { session: s1, threads: [], turns: [], jobs: [] };
    b["GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"] = { start: 0, end: 2, entries: [{ kind: "step", text: "k1-0" }, { kind: "step", text: "k1-1" }] };
    const { host, core } = await started(b);
    const ui = core.connect();
    const values = new Map();
    const timelines = () => host.requests.flatMap((r) => {
      const path = r.url.replace("https://stillfail.test/admin/api", "");
      if (r.method === "POST" && path === "/batch") return (JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]).filter((g) => g.includes("/sessions/k1/timeline"));
      return path.includes("/sessions/k1/timeline") ? [path] : [];
    }).length;
    const held = () => core.inner.data.logCount("transcript", "ws/st", "k1", 0, 100);
    subscribe(core, ui, 1, { topic: "history", station: "ws/st", key: "k1" });
    await host.time.pass(2_000, 40);
    apply(host, values);
    assert.equal(held(), 2, "shown");
    const before = timelines();
    call(core, ui, 2, what, params);
    await host.time.pass(2_000, 40);
    const emitted = host.takeEmitted();
    assert.deepEqual(answers(emitted, 2), { id: 2, ok: null }, `${what} answered`);
    host.emitted.push(...emitted);
    apply(host, values);
    assert.ok(timelines() > before, "read again from its station");
    assert.equal(held(), 2, "held again");
    core.close();
  });
}
