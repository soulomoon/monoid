// What a station says again as it is held writes nothing (as Pion's `sync` `guarded_writes_test.pion` holds that
// core's): an entry, a letter or a job said again changes no row and runs no trigger (`log_bytes` as it was), one
// edited is written anew (its count and `said` moved with it); a thread said again writes nothing, one that moved sets
// only what moved (`thread_digest`, which only the Pion core keeps, dropped by its trigger), its members only those
// that came or went.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Data, dbName } from "../src/data.ts";
import { JOB_PUT } from "../src/db/jobs.ts";
import { threadPut } from "../src/db/sessions-threads.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost, flush } from "../src/testing.ts";
import { run } from "./run.ts";

const ST = "w/gw";

/// Pion `store::sql_ensure_thread_digest`, the table only that core keeps and the triggers that keep it.
const THREAD_DIGEST = `CREATE TABLE IF NOT EXISTS thread_digest (station TEXT NOT NULL, id INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (station, id)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS thread_digest_drop_ins AFTER INSERT ON thread BEGIN DELETE FROM thread_digest WHERE station = NEW.station AND id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS thread_digest_drop_upd AFTER UPDATE ON thread BEGIN DELETE FROM thread_digest WHERE station = OLD.station AND id = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS thread_digest_drop_del AFTER DELETE ON thread BEGIN DELETE FROM thread_digest WHERE station = OLD.station AND id = OLD.id; END;`;

async function opened() {
  const host = new FakeHost();
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  host.openDbHook = (name) => (name === dbName("s1") ? sql : null);
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  await run(data.open(["s1"]));
  const one = (q: string, params: (string | number)[] = []) => sql.all(q, params)[0]?.[0] ?? null;
  const changes = () => Number(one("SELECT total_changes()"));
  return { data, runner, sql, one, changes };
}

const entry = (n: number, text: string) => ({ kind: "message", n, text, at: 1000 });

test("an entry said again as it is held changes nothing; one edited is written anew, counted and said as it is", async () => {
  const { data, runner, one, changes } = await opened();
  try {
    data.putItems("entry", ST, "7", Array.from({ length: 50 }, (_, i) => [i + 1, entry(i + 1, `hello ${i + 1}`)]));
    await flush();
    await run(data.logsCounted());
    const bytes = Number(one("SELECT bytes FROM log_bytes WHERE tbl = 'entry' AND station = ? AND id = 7", [ST]));
    assert.equal(bytes, Number(one("SELECT sum(length(json)) FROM entry WHERE station = ? AND thread = 7", [ST])));
    assert.equal(one("SELECT count(*) FROM said WHERE station = ? AND thread = 7", [ST]), 50);
    const before = changes();
    for (let i = 1; i <= 50; i++) data.putItems("entry", ST, "7", [[i, entry(i, `hello ${i}`)]]);
    data.putItems("entry", ST, "7", Array.from({ length: 50 }, (_, i) => [i + 1, entry(i + 1, `hello ${i + 1}`)]));
    await flush();
    assert.equal(changes(), before, "said again: no change");
    assert.equal(Number(one("SELECT bytes FROM log_bytes WHERE tbl = 'entry' AND station = ? AND id = 7", [ST])), bytes);
    // One edited: written anew, its count moved by what its JSON grew, `said` its new text.
    data.putItems("entry", ST, "7", [[3, entry(3, "hello there, edited")]]);
    await flush();
    const grew = JSON.stringify(entry(3, "hello there, edited")).length - JSON.stringify(entry(3, "hello 3")).length;
    assert.equal(Number(one("SELECT bytes FROM log_bytes WHERE tbl = 'entry' AND station = ? AND id = 7", [ST])), bytes + grew);
    assert.equal(Number(one("SELECT bytes FROM log_bytes WHERE tbl = 'entry' AND station = ? AND id = 7", [ST])), Number(one("SELECT sum(length(json)) FROM entry WHERE station = ? AND thread = 7", [ST])));
    assert.equal(one("SELECT text FROM said WHERE station = ? AND thread = 7 AND seq = 3", [ST]), "hello there, edited");
    assert.equal(one("SELECT count(*) FROM said WHERE station = ? AND thread = 7", [ST]), 50);
  } finally {
    runner.shutdown();
  }
});

test("a letter said again as it is held changes nothing", async () => {
  const { data, runner, changes } = await opened();
  try {
    const items = Array.from({ length: 50 }, (_, i): [number, unknown] => [i + 1, { n: i + 1, text: "l" }]);
    data.putItems("letter", ST, "7", items);
    await flush();
    const before = changes();
    data.putItems("letter", ST, "7", items);
    await flush();
    assert.equal(changes(), before);
  } finally {
    runner.shutdown();
  }
});

test("a job said again as it is held changes nothing and keeps its rowid; one moved is written anew, the latest", async () => {
  const { data, runner, sql, one, changes } = await opened();
  try {
    data.putJob(ST, { id: "j1", session: "k1", state: "running" }, true);
    data.putJob(ST, { id: "j2", session: "k1", state: "running" }, true);
    await flush();
    const rowid = one("SELECT rowid FROM job WHERE id = 'j1'");
    const before = changes();
    for (let i = 0; i < 50; i++) data.putJob(ST, { id: "j1", session: "k1", state: "running" }, true);
    await flush();
    assert.equal(changes(), before);
    // The statement alone, given the row as held (every column, NULLs too): nothing.
    const held = sql.all("SELECT station, id, session, open, ord, chat, json FROM job WHERE id = 'j1'")[0]!;
    assert.equal(sql.run(JOB_PUT, held), 0);
    assert.equal(one("SELECT rowid FROM job WHERE id = 'j1'"), rowid);
    data.putJob(ST, { id: "j1", session: "k1", state: "exited" }, false);
    await flush();
    assert.ok(Number(one("SELECT rowid FROM job WHERE id = 'j1'")) > Number(one("SELECT rowid FROM job WHERE id = 'j2'")), "written anew, the latest");
  } finally {
    runner.shutdown();
  }
});

const thread = (title: string, members: string[], last: number) => ({ id: 7, title, createdAt: 10, sessions: members.map((session) => ({ session })), lastMessage: { createdAt: 20 }, last });

test("a thread said again writes nothing; one moved sets what moved, its digest dropped, its members only those that came or went", async () => {
  const { data, runner, sql, one, changes } = await opened();
  try {
    sql.exec(THREAD_DIGEST);
    const digest = () => sql.run("INSERT OR REPLACE INTO thread_digest (station, id, digest) VALUES (?, 7, 'd')", [ST]);
    data.putThread(ST, thread("a", ["s1", "s2"], 3));
    await flush();
    assert.equal(one("SELECT count(*) FROM thread_member WHERE station = ? AND thread = 7", [ST]), 2);
    const s1 = one("SELECT rowid FROM thread_member WHERE session = 's1'");
    digest();
    const before = changes();
    for (let i = 0; i < 50; i++) data.putThread(ST, thread("a", ["s1", "s2"], 3));
    await flush();
    assert.equal(changes(), before, "said again: no change");
    assert.equal(one("SELECT count(*) FROM thread_digest WHERE station = ? AND id = 7", [ST]), 1, "no trigger ran");
    // Its number alone moved: one row updated, its digest dropped, no member written.
    data.putThread(ST, thread("a", ["s1", "s2"], 4));
    await flush();
    // (`total_changes()` counts what triggers change too: the row and its digest)
    assert.equal(changes(), before + 2);
    assert.equal(one("SELECT last FROM thread WHERE station = ? AND id = 7", [ST]), 4);
    assert.equal(one("SELECT count(*) FROM thread_digest WHERE station = ? AND id = 7", [ST]), 0);
    // Its members moved: s2 gone, s3 come, s1 left as it was.
    digest();
    const at = changes();
    data.putThread(ST, thread("b", ["s1", "s3"], 4));
    await flush();
    assert.equal(changes(), at + 4, "row, its digest, one member gone, one come");
    assert.equal(one("SELECT rowid FROM thread_member WHERE session = 's1'"), s1);
    assert.equal(one("SELECT count(*) FROM thread_member WHERE session = 's2'"), 0);
    assert.equal(one("SELECT count(*) FROM thread_member WHERE session = 's3' AND thread = 7"), 1);
    assert.equal(one("SELECT count(*) FROM thread_digest WHERE station = ? AND id = 7", [ST]), 0);
    assert.deepEqual(sql.all("SELECT first_member, sort_at, created_at FROM thread WHERE station = ? AND id = 7", [ST])[0], ["s1", 20, 10]);
    assert.ok(String(one("SELECT json FROM thread WHERE station = ? AND id = 7", [ST])).includes('"title":"b"'));
  } finally {
    runner.shutdown();
  }
});

test("a thread's update names only the columns that moved, the statement the Pion core writes", () => {
  assert.ok(threadPut(["last"]).endsWith(" ON CONFLICT (station, id) DO UPDATE SET last = excluded.last"));
  assert.ok(threadPut(["listed", "json"]).endsWith("DO UPDATE SET listed = excluded.listed, json = excluded.json"));
});
