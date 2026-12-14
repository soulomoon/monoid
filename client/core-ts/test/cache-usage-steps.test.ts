// The device's page of what it keeps (`cache.usage`) read a page at a time (kept-cache.ts `CacheUsageRead`,
// `cacheTitles`; station/calls.ts `handlers.cacheUsage`): on a database ten times as large each step still reads one
// statement of at most a page of rows and each turn of the call does as much, only the number of steps grows; on a
// database nothing writes the answer is what reading all of it at once said (counted of the rows themselves, here);
// a read that the agents write under every step still answers, in as many steps, what was kept between its start and
// its end; a page asked while it reads has its first value out before the read's next step; the trees (`md_kept`) are
// counted by their triggers as the logs are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { Data, dbName } from "../src/data.ts";
import { CACHE_ROWS_STEP, CACHE_TITLES_STEP, type CacheChat } from "../src/db/kept-cache.ts";
import { ensureMdKept } from "../src/db/schema.ts";
import { handlers } from "../src/core/execute.ts";
import * as format from "../src/format.ts";
import { mdKey } from "../src/markdown.ts";
import type { Sql, SqlRow, SqlValue } from "../src/host.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, flush, jsonResponse } from "../src/testing.ts";
import { call, subscribe } from "./helpers.ts";
import { run } from "./run.ts";
import { install } from "../src/station/calls.ts";

install();

// deno-lint-ignore no-explicit-any
type J = any;

/// A database that notes each statement and how many rows it gave.
class Noted implements Sql {
  readonly inner: NodeSql;
  read: { sql: string; rows: number }[] = [];
  constructor(inner: NodeSql) {
    this.inner = inner;
  }
  exec(sql: string): void {
    this.inner.exec(sql);
  }
  run(sql: string, params?: readonly SqlValue[]): number {
    return this.inner.run(sql, params);
  }
  all(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    const rows = this.inner.all(sql, params);
    this.read.push({ sql, rows: rows.length });
    return rows;
  }
  close(): void {}
}

function fresh() {
  const host = new FakeHost();
  let noted: Noted | null = null;
  host.openDbHook = (name) => {
    if (noted === null) {
      const sql = new NodeSql(new DatabaseSync(":memory:"), true);
      host.sqls.set(name, sql);
      noted = new Noted(sql);
    }
    return noted;
  };
  const runner = new Runner(host.time.clock);
  const open = async () => {
    const d = new Data(host, runner, { owner: () => "s1" });
    await run(d.open(["s1"]));
    return d;
  };
  return { host, runner, open, sql: () => noted! };
}

/// `chats` chats of two stations, each with two entries, a session with two transcript items (every fifth chat's
/// session shared with the chat before it), a file shown small every third and a tree read for it.
async function seed(data: Data, chats: number, stations = ["w/a", "w/b"]): Promise<void> {
  for (let i = 1; i <= chats; i++) {
    const station = stations[i % 2]!;
    const session = i % 5 === 0 ? `k${i - 2}` : `k${i}`;
    data.putThread(station, { id: i, title: `chat ${i}`, sessions: [{ session }] });
    data.putItems("entry", station, String(i), [[1, { text: "x".repeat(20 + (i % 13)) }], [2, { text: `第 ${i} 条` }]]);
    data.putItems("transcript", station, session, [[0, { a: "y".repeat(i % 31) }], [1, { a: "b" }]]);
    if (i % 3 === 0) data.keepFile(station, session, `${i}.png`, "thumb", "image/png", "z".repeat(40 + (i % 7)));
    data.mdStore(station, `t:${i}`)!.put(`1.${i}.a.b`, JSON.stringify([["p", [[0, i % 17]]]]));
  }
  await flush();
  await run(data.written);
  await run(data.logsCounted());
}

/// What each chat keeps as reading all of it at once says (its rows summed: the entries, its sessions' transcripts and
/// files with their first chat, the trees read for it or its sessions), its title as its whole record makes it.
function whole(sql: Sql): { station: string; thread: number; title: string | null; sessions: string[]; bytes: number }[] {
  const out = new Map<string, { station: string; thread: number; title: string | null; sessions: string[]; bytes: number }>();
  const of = (station: string, thread: number) => {
    const k = `${station}\0${thread}`;
    if (!out.has(k)) out.set(k, { station, thread, title: null, sessions: [], bytes: 0 });
    return out.get(k)!;
  };
  for (const r of sql.all("SELECT station, thread, sum(length(json)) FROM entry GROUP BY station, thread")) of(r[0] as string, r[1] as number).bytes += Number(r[2]);
  const first = new Map<string, number>();
  for (const r of sql.all("SELECT station, session, thread FROM thread_member ORDER BY station, session, thread")) {
    of(r[0] as string, r[2] as number).sessions.push(r[1] as string);
    if (!first.has(`${r[0]}\0${r[1]}`)) first.set(`${r[0]}\0${r[1]}`, r[2] as number);
  }
  for (const q of ["SELECT station, session, sum(length(json)) FROM transcript GROUP BY station, session", "SELECT station, session, sum(size) FROM file_kept GROUP BY station, session"]) {
    for (const r of sql.all(q)) {
      const thread = first.get(`${r[0]}\0${r[1]}`);
      if (thread !== undefined) of(r[0] as string, thread).bytes += Number(r[2]);
    }
  }
  for (const r of sql.all("SELECT station, of, sum(size) FROM md_kept GROUP BY station, of")) {
    const at = r[1] as string;
    const thread = at.startsWith("t:") ? Number(at.slice(2)) : first.get(`${r[0]}\0${at.slice(2)}`);
    if (thread !== undefined) of(r[0] as string, thread).bytes += Number(r[2]);
  }
  for (const row of out.values()) {
    const json = sql.all("SELECT json FROM thread WHERE station = ? AND id = ?", [row.station, row.thread])[0]?.[0];
    row.title = json === undefined ? null : format.chatTitle(JSON.parse(json as string));
  }
  return [...out.values()].filter((r) => r.bytes > 0).sort((a, b) => a.station.localeCompare(b.station) || a.thread - b.thread);
}

const shown = (chats: CacheChat[]) =>
  chats.map(({ view, ...r }) => ({ station: r.station, thread: r.thread, title: view === null ? null : format.chatTitle(view), sessions: r.sessions, bytes: r.bytes }))
    .sort((a, b) => a.station.localeCompare(b.station) || a.thread - b.thread);

/// The database's read a step at a time, its titles a page at a time: what each step read.
function stepped(data: Data, sql: Noted): { chats: CacheChat[]; steps: { sql: string; rows: number }[][] } {
  const [{ read, titles }] = data.cacheUsageReads();
  const steps: { sql: string; rows: number }[][] = [];
  const step = (f: () => void) => {
    const from = sql.read.length;
    f();
    steps.push(sql.read.slice(from));
  };
  let done = false;
  while (!done) step(() => (done = read!.step()));
  const chats = read!.chats();
  for (let at = 0; at < chats.length; at += CACHE_TITLES_STEP) step(() => titles!(chats, at, CACHE_TITLES_STEP));
  return { chats, steps };
}

test("each_step_reads_one_page_however_large_the_database_and_all_of_them_say_what_reading_it_whole_said", async () => {
  const counts: number[] = [];
  for (const chats of [300, 3000]) {
    const { open, sql, runner } = fresh();
    const data = await open();
    await seed(data, chats);
    const { chats: read, steps } = stepped(data, sql());
    assert.deepEqual(shown(read), whole(sql().inner), `${chats} chats: what reading it whole said`);
    for (const s of steps) {
      assert.equal(s.length, 1, `${chats} chats: one statement a step (${s.map((x) => x.sql).join(" | ")})`);
      assert.ok(s[0]!.rows <= CACHE_ROWS_STEP, `${chats} chats: at most a page (${s[0]!.rows})`);
    }
    counts.push(steps.length);
    runner.shutdown();
  }
  // (more steps, each as large: ten times the chats, ten times as many steps or so)
  assert.ok(counts[1]! > counts[0]! * 5 && counts[1]! < counts[0]! * 15, `steps ${counts.join(" → ")}`);
});

test("a_read_written_under_at_every_step_answers_in_as_many_steps_what_was_kept_between_its_start_and_its_end", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  await seed(data, 3000);
  const total = (rows: { bytes: number }[]) => rows.reduce((n, r) => n + r.bytes, 0);
  const before = total(whole(sql().inner));
  const quiet = stepped(data, sql()).steps.length;
  const [{ read }] = data.cacheUsageReads();
  let steps = 0;
  for (let n = 0; !read!.step(); n++) {
    steps++;
    assert.ok(steps <= quiet, `answered within ${quiet} steps`);
    // (an agent at work: its transcript written under the read, its count with it, every step)
    data.putItems("transcript", "w/a", "k2", [[2 + n, { a: "w".repeat(50) }]]);
    await flush();
  }
  const after = total(whole(sql().inner));
  const said = total(read!.chats());
  assert.ok(before < after, "written meanwhile");
  assert.ok(said >= before && said <= after, `${before} ≤ ${said} ≤ ${after}`);
  runner.shutdown();
});

test("the_call_answers_the_first_few_and_what_all_of_them_take_each_turn_a_page_however_many_chats", async () => {
  const most: number[] = [];
  for (const chats of [300, 3000]) {
    const { host, open, sql, runner } = fresh();
    const data = await open();
    await seed(data, chats);
    // (the call's turns: what is read between two of them)
    const turns: number[] = [];
    let from = sql().read.length;
    const inner = {
      data,
      host,
      store: { turn: () => Effect.sync(() => (turns.push(sql().read.length - from), (from = sql().read.length))) },
      driveKept: { usage: () => Effect.succeed(0), chatFiles: () => Effect.succeed([]) },
    } as J;
    for (const first of [undefined, chats]) {
      turns.length = 0;
      from = sql().read.length;
      const answer = await runner.run(handlers.cacheUsage!(inner, { kind: "cacheUsage", first } as J, () => {}, [1, 1], {} as J)) as J;
      const all = whole(sql().inner);
      assert.equal(answer.count, all.length, "how many");
      assert.equal(answer.messages, all.reduce((n, r) => n + r.bytes, 0), "what all of them take");
      assert.equal(answer.chats.length, first ?? 8, "the first few, or as many as asked");
      assert.ok(answer.chats.every((c: J) => c.title !== null), "each answered with its title");
      most.push(Math.max(...turns));
    }
    runner.shutdown();
  }
  // (a turn's statements: the counts' check and a page of rows, or a page of titles)
  for (const m of most) assert.ok(m <= 4, `statements a turn: ${most.join(", ")}`);
});

test("a_page_asked_while_what_is_kept_is_read_has_its_first_value_out_before_the_reads_next_step", async () => {
  const host = new FakeHost();
  const expires = host.nowMs() / 1000 + 3600;
  host.store(STORAGE_KEY, [{ sub: "s1", email: "s1@example.com", name: "s1", picture: "", access: "access-s1", refresh: "refresh-s1", access_expires: expires }]);
  host.store("device/prefs", { device: { workspace: "ws1" } });
  const me = { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "WS 1" }], invitations: [], relay_url: "https://relay.test" };
  host.onFetch((req) => (req.url.endsWith("/v1/me") ? jsonResponse(200, me) : jsonResponse(200, { id: "ws1", name: "WS 1", members: [], stations: [] })));
  const core = await Core.create(host, { sample: 0, clock: host.time.clock });
  core.inner.data.put("me", "s1", me);
  core.inner.cloudSync.recomputeOwners();
  await seed(core.inner.data, 3000, ["ws1/a", "ws1/b"]);
  const sql = host.sqls.get(dbName("s1")) as NodeSql;
  const seen: string[] = [];
  const emit = host.emit.bind(host);
  host.emit = (client, message) => {
    seen.push(`emit ${String((message as { id?: unknown }).id)}`);
    emit(client, message);
  };
  const ui = core.connect();
  const all = sql.all.bind(sql);
  sql.all = (q: string, p?: readonly SqlValue[]) => {
    if (/FROM (log_bytes|thread_member|file_kept) (WHERE \(|ORDER BY)/.test(q)) {
      seen.push("step");
      // (the page asked as the read's first step is read: however many steps a turn of the test's loop runs)
      if (!seen.includes("asked")) {
        seen.push("asked");
        subscribe(core, ui, 2, { topic: "prefs" });
      }
    }
    return all(q, p);
  };
  call(core, ui, 1, "cache.usage", {});
  for (let i = 0; i < 5000 && !seen.includes("emit 1"); i++) await flush();
  assert.ok(seen.includes("asked"), "the read begun");
  const asked = seen.indexOf("asked");
  const out = seen.indexOf("emit 2");
  assert.ok(out > asked, `the page's first value out: ${seen.slice(asked, asked + 40).join(", ")}`);
  assert.ok(seen.slice(asked, out).filter((x) => x === "step").length <= 1, `at most the step going on before it: ${seen.slice(asked, out).join(", ")}`);
  assert.ok(seen.slice(out).includes("step"), "the read went on after it");
  assert.ok(seen.includes("emit 1"), "and answered");
  await core.close();
});

test("a_trees_key_is_never_a_number_so_pc_log_count_keeps_it_as_the_text_it_is", () => {
  // (schema.ts: `pc_log_count.n`, of INTEGER affinity, holds a tree's key where it holds a log's number; a key with two
  // dots or more is no number SQLite would take it for)
  for (const text of ["", "a", "12", "1.5", "hello **world**"]) assert.ok(mdKey(text).split(".").length >= 3, mdKey(text));
});

test("first_md_kept_flush_creates_table_and_triggers_without_scanning_sqlite_master", async () => {
  const { open, sql, runner } = fresh();
  const data = await open();
  const from = sql().read.length;
  data.mdStore("w/a", "t:1")!.put("1.1.a.b", JSON.stringify([["p", [[0, 1]]]]));
  await flush();
  await run(data.written);
  const masterReads = sql().read.slice(from).filter((r) => r.sql.includes("sqlite_master"));
  assert.deepEqual(masterReads, [], "first flushMd must not scan sqlite_master");
  const triggers = sql().inner.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'md_kept'");
  assert.equal(triggers.length, 4, "all four md_kept count triggers created");
  // Default fresh=false remains idempotent when md_kept and its triggers already exist.
  assert.doesNotThrow(() => ensureMdKept(sql().inner, true));
  const after = sql().inner.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'md_kept'");
  assert.equal(after.length, 4, "triggers stay intact after idempotent ensureMdKept");
  runner.shutdown();
});
