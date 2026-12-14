// A chat's things (`chatThings`, `imageNear`) read of its entries alone: never its letters' log nor a `/letters` read,
// only the entries that may say something besides words and the messages their edits change, kept for a few chats
// (`#thingsKept`) so a page shown again reads nothing; what comes out is what all of its entries merged would make.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, subscribe, v } from "./helpers.ts";
import { base, started, threadView } from "./station-fixture.ts";
import { Data, dbName } from "../src/data.ts";
import type { SqlRow, SqlValue } from "../src/host.ts";
import { run } from "./run.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../src/hosts/wasm-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { merge } from "../src/entries.ts";

// deno-lint-ignore no-explicit-any
type J = any;
function assertThingsRead(q: string) {
  assert.doesNotMatch(q, /FROM letter\b|SELECT min\(n\), max\(n\), count\(\*\) FROM entry/i);
  if (/FROM entry(?:_thing)?\b/i.test(q) && /\bjson\b/i.test(q) && /\bBETWEEN\b/i.test(q)) assert.match(q, /FROM entry_thing AS t/);
}
const S = "ws/st";
const N = 2000;
const said = (n: number, over: J = {}) => ({ thread: 7, n, kind: "message", ts: `${n}.0`, authorKind: "agent", author: "k1", authorName: null, authorPicture: "https://cdn.example.com/u.png", attachments: [], text: `第 ${n} 句`, at: n * 1000, ...over });
const file = (name: string) => ({ name, path: name === "shot1200.png" || name === "shot1600.png" ? "relative/shot.png" : `/w/k1/${name}`, size: 10 });
const edit = (n: number, target: number, over: J = {}) => ({ thread: 7, n, kind: "edit", target, at: n * 1000, ...over });

/// 2,000 entries: 10 with a picture or a link, one plain message an edit gives a link, one linked message an edit
/// takes it from.
function entries(): J[] {
  const out: J[] = [];
  for (let n = 1; n <= N; n++) {
    if (n === 400) out.push(said(n, { text: "https://example.com/removed", attachments: [file("shot400.png")] }));
    else if (n % 200 === 0) out.push(said(n, n % 400 === 0 ? { attachments: [file(`shot${n}.png`)] } : { text: `看 https://example.com/p/${n}` }));
    else if (n === 1500) out.push(edit(n, 77, { text: "补上 https://example.com/later", attachments: [file("added.pdf")] }));
    else if (n === 1550) out.push(edit(n, 400, { text: "不要链接了", attachments: [] }));
    else out.push(said(n));
  }
  return out;
}

test("a_chats_things_read_cold_read_only_what_may_say_something_besides_words_and_none_of_its_letters", async () => {
  const all = entries();
  const { host, core } = await started({
    ...base(),
    "GET /threads": [threadView(7, N)],
    "GET /threads/7/entries?limit=50": { first: 1, last: N, entries: all },
  });
  await host.time.pass(500, 10);
  const sql = host.sqls.get(dbName("s1"))!;
  const ran: { q: string; rows: number }[] = [];
  const read = sql.all.bind(sql);
  sql.all = (q: string, params?: readonly SqlValue[]): SqlRow[] => {
    const rows = read(q, params);
    if (/^SELECT n FROM entry .*BETWEEN/.test(q)) {
      assert.ok(!probed.has(slice) && rows.length <= 512, "at most one number window per turn");
      probed.add(slice);
    }
    ran.push({ q, rows: rows.length });
    return rows;
  };
  const turn = core.inner.store.turn.bind(core.inner.store);
  let slice = 0;
  const probed = new Set<number>();
  core.inner.store.turn = () => {
    slice++;
    return turn();
  };
  const asked = host.requests.length;
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "chatThings", station: S, thread: 7 });
  subscribe(core, ui, 2, { topic: "imageNear", station: S, thread: 7, path: "/w/k1/shot800.png" });
  await host.time.pass(500, 10);
  apply(host, values);
  assert.equal(ran.filter((r) => /\bFROM letter\b/.test(r.q)).length, 0, "no statement of the letters' log");
  assert.equal(host.requests.slice(asked).filter((r) => r.url.includes("/letters")).length, 0, "no /letters read");
  core.inner.store.turn = turn;
  const pass1 = ran.filter((r) => r.q.includes("json_array_length(e.json, '$.attachments')"));
  assert.equal(pass1.length, 1, "its things read once for both pages");
  assert.match(pass1[0]!.q, /FROM entry_thing AS t/);
  assert.equal(ran.filter(({ q }) => /SELECT n FROM entry .* ORDER BY n DESC/.test(q) && q.includes("BETWEEN")).length, 4);
  assert.equal(host.requests.slice(asked).filter(r => r.url.includes("/entries?from=1&to=")).length, 0);
  for (const { q } of ran) assertThingsRead(q);
  const rowsRead = ran.filter((r) => /\bFROM entry(?:_thing)?\b/.test(r.q) && /\bjson\b/.test(r.q)).reduce((a, r) => a + r.rows, 0);
  assert.equal(rowsRead, 13, `only the entries that may say something read: ${rowsRead}`);
  const things = v(values, 1);
  assert.equal(things.whole, true);
  // The plain message an edit linked is among its links; the one an edit took its link from is not.
  assert.deepEqual(things.links.map((t: J) => t.seq).sort((a: number, b: number) => a - b), [77, 200, 600, 1000, 1400, 1800]);
  assert.deepEqual(things.media.map((t: J) => t.seq), [2000, 1600, 1200, 800]);
  assert.deepEqual(things.files.map((t: J) => [t.seq, t.file.name]), [[77, "added.pdf"]]);
  const near = v(values, 2);
  assert.deepEqual([near.count, near.index, near.before?.name ?? null, near.after?.name], [4, 0, null, "shot1200.png"]);
  // What all of its entries merged make: the same messages.
  const whole = merge(all).filter((m: J) => (Array.isArray(m.attachments) && m.attachments.length > 0) || String(m.text ?? "").includes("://"));
  assert.deepEqual(whole.map((m: J) => m.seq), [77, 200, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000]);
  const candidates = [...core.inner.data.logThings(S, "7", N).values()];
  assert.equal(JSON.stringify(merge(candidates).filter((m: J) => m.attachments?.length || m.text?.includes("://"))), JSON.stringify(whole));
  // Shown again: nothing read.
  ran.length = 0;
  subscribe(core, ui, 3, { topic: "imageNear", station: S, thread: 7, path: "relative/shot.png" });
  subscribe(core, ui, 4, { topic: "chatThings", station: S, thread: 7, q: "example" });
  await host.time.pass(500, 10);
  apply(host, values);
  assert.equal(ran.filter((r) => /\bFROM entry(?:_thing)?\b/.test(r.q) && /\bjson\b/.test(r.q)).length, 0, "kept: no entry read");
  assert.equal(ran.filter((r) => /\bFROM letter\b/.test(r.q)).length, 0);
});

test("things reads keep six chats and retry both SQL passes after SQLITE_BUSY", async () => {
  const { core, host } = await started();
  try {
    const sql = host.sqls.get(dbName("s1"))!;
    const data = core.inner.data;
    const load = (id: number) => data.logThings(S, String(id), 2100);
    const first = load(1);
    const second = load(2);
    for (let i = 3; i <= 7; i++) load(i);
    assert.equal(load(2), second);
    assert.notEqual(load(1), first);
    sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1050) INSERT INTO entry(station,thread,n,json) SELECT 'ws/st',8,n,json_object('kind','message','n',n,'text','plain','attachments',json('[]')) FROM seq");
    sql.exec("INSERT INTO entry(station,thread,n,json) SELECT station,thread,n+1050,json_object('kind','edit','n',n+1050,'target',n,'text','https://example.com') FROM entry WHERE thread = 8");
    const all = sql.all.bind(sql);
    for (const marker of ["json_array_length", "CAST(value AS INTEGER)"]) {
      sql.all = (q, params) => {
        if (q.includes(marker)) throw new Error("SQLITE_BUSY");
        return all(q, params);
      };
      assert.throws(() => load(8), /SQLITE_BUSY/);
    }
    sql.all = all;
    assert.equal(load(8).size, 2100);
  } finally {
    core.close();
  }
});

test("a busy background probe wakes the visible things page for another read", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /threads": [threadView(7, N)],
    "GET /threads/7/entries?limit=50": { first: 1, last: N, entries: entries() },
  });
  try {
    await host.time.pass(500, 10);
    const sql = host.sqls.get(dbName("s1"))!;
    const all = sql.all.bind(sql);
    let windows = 0;
    sql.all = (q, params) => {
      if (/^SELECT n FROM entry .*BETWEEN/.test(q) && ++windows === 2) throw new Error("SQLITE_BUSY");
      return all(q, params);
    };
    const values = new Map();
    subscribe(core, core.connect(), 1, { topic: "chatThings", station: S, thread: 7 });
    await host.time.pass(500, 10);
    apply(host, values);
    assert.equal(windows, 5);
    assert.equal(v(values, 1).whole, true);
  } finally {
    core.close();
  }
});

test("entry zero cannot extend an already complete suffix below one", async () => {
  const { core } = await started({ ...base(), "GET /threads": [threadView(7, 3)], "GET /threads/7/entries?limit=50": { last: 3, entries: [] } });
  try {
    const db = core.inner.data.of(S)!;
    const read = () => core.inner.stationTopics.compute({ topic: "letters", station: S, thread: 7, things: true }) as J;
    db.putLog("entry", S, "7", [1, 2, 3].map(n => [n, said(n)]));
    assert.equal(read().ok.whole, true);
    db.putLog("entry", S, "7", [[0, said(0)]]);
    assert.deepEqual(db.logUnbrokenLowStep("entry", S, "7"), { done: true, low: 1 });
    assert.equal(read().ok.whole, true);
    db.putLog("letter", S, "7", [[1, said(1)]]);
    assert.deepEqual(db.logUnbrokenLowStep("letter", S, "7"), { done: true, low: 1 });
    db.putLog("letter", S, "7", [[-1, said(-1)], [0, said(0)], [2, said(2)]]);
    assert.deepEqual(db.logUnbrokenLowStep("letter", S, "7"), { done: true, low: 1 });
  } finally {
    core.close();
  }
});

test("entry zero cannot replace a missing message when reporting whole", async () => {
  const { core } = await started({ ...base(), "GET /threads": [threadView(7, 3)], "GET /threads/7/entries?limit=50": { last: 3, entries: [] } });
  try {
    core.inner.data.putItems("entry", S, "7", [0, 1, 3].map((n) => [n, said(n)]));
    const read = () => core.inner.stationTopics.compute({ topic: "letters", station: S, thread: 7, things: true }) as J;
    assert.equal(read().ok.whole, false);
  } finally {
    core.close();
  }
});

test("chat things cold VM steps per turn stay bounded with 13 candidates at 2k and 20k", async (ctx) => {
  const sqlite = await (await import("@sqlite.org/sqlite-wasm")).default();
  const measure = async (size: number) => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite), meter);
    const host = new FakeHost();
    host.openDbHook = name => name === dbName("s1") ? sql : null;
    const runner = new Runner(host.time.clock);
    const data = new Data(host, runner, { owner: () => "s1" });
    await run(data.open(["s1"]));
    const db = data.of(S)!;
    try {
      const all = entries();
      db.putLog("entry", S, "7", all.map(row => [row.n, row]));
      if (size > N) sql.run("WITH RECURSIVE nums(n) AS (VALUES(2001) UNION ALL SELECT n+1 FROM nums WHERE n<?) INSERT INTO entry(station,thread,n,json) SELECT ?,7,n,json_object('n',n,'kind','message','text','plain') FROM nums", [size, S]);
      // Raw updates invalidate every entry cache. Exercise escaping on the indexed cold path.
      for (const [n, escaped] of [[200, "https:\\/\\/"], [600, "https\\u003a\\u002f\\u002f"]] as const) {
        sql.run("UPDATE entry SET json = ? WHERE station = ? AND thread = 7 AND n = ?", [JSON.stringify(all[n - 1]).replace("https://example.com", escaped + "example.com"), S, n]);
      }
      const read = sql.all.bind(sql);
      const steps = () => {
        const table = meter.table(true);
        return table.entries.reduce((total, e) => total + e.steps, table.other.steps);
      };
      const peaks: number[] = [];
      const windows: number[] = [];
      const measurePage = (latest: number, expected: number) => {
        let peak = 0, count = 0, pass = "";
        sql.all = (q, params) => {
          assertThingsRead(q);
          if (q.includes("json_array_length")) pass = q;
          const rows = read(q, params);
          if (/^SELECT n FROM entry .*BETWEEN/.test(q)) {
            count++;
            assert.ok(rows.length <= 512);
          }
          return rows;
        };
        steps();
        assert.equal(db.logEnds("entry", S, "7")?.max, latest);
        const hits = db.logThings(S, 7, latest);
        assert.equal(hits.size, 13);
        assert.ok(hits.has(200) && hits.has(600), "escaped URLs indexed");
        for (;;) {
          const before = count;
          const result = db.logUnbrokenLowStep("entry", S, "7");
          peak = Math.max(peak, steps());
          assert.ok(count <= before + 1 && count <= expected);
          if (result.done) {
            assert.equal(result.low, 1);
            break;
          }
        }
        sql.all = read;
        assert.equal(count, expected);
        assert.match(pass, /FROM entry_thing AS t/);
        const plan = JSON.stringify(read("EXPLAIN QUERY PLAN " + pass, [S, 7, 1, latest]));
        assert.match(plan, /SEARCH t USING PRIMARY KEY/);
        assert.match(plan, /SEARCH e USING PRIMARY KEY/);
        assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/);
        assert.ok(peak > 0 && peak <= 4500, JSON.stringify({ peak, count, size }));
        peaks.push(peak);
        windows.push(count);
      };
      measurePage(size, Math.ceil(size / 512));
      steps();
      db.putLog("entry", S, "7", [[size + 1, said(size + 1)]]);
      const write = steps();
      measurePage(size + 1, 0);
      for (let i = 1; i <= 6; i++) db.logThings(S, i, 1);
      measurePage(size + 1, 0);
      sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,7,?,?)", [S, size + 2, JSON.stringify(said(size + 2))]);
      measurePage(size + 2, Math.ceil((size + 2) / 512));
      ctx.diagnostic(JSON.stringify({ size, peaks, windows, write }));
      return [...peaks, write];
    } finally {
      db.close();
      runner.shutdown();
    }
  };
  const small = await measure(2000), large = await measure(20000);
  for (const [i, n] of large.entries()) assert.ok(n > 0 && n <= small[i]! * 1.15, JSON.stringify({ small, large }));
});
