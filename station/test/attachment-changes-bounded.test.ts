import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest } from "../../shared/digest.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Store } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const binary = pionBinary();

function fixture(reader?: string | null) {
  const data = mkdtempSync(join(tmpdir(), "revisions-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  db.exec(`
    INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws)
      VALUES('s','chat','thread','claude','cc','/w','t',1,1,'w');
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<35)
      INSERT INTO threads(id,surface,channel,thread_ts,home,created_at) SELECT i,'chat','CHAT',i,'s',i FROM seq;
    INSERT INTO thread_sessions(thread,session,connect,joined_at) SELECT id,'s','chat',id FROM threads;
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1001)
      INSERT INTO entries(thread,n,kind,author_kind,author,text,at,attachments)
      SELECT 1,i,'message','agent','s','body '||i,i,'[{"name":"a.html","path":"old/a.html","size":3}]' FROM seq;
    INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (1,1002,'edit',1,'agent','s','edit',1002);
    INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter)
      VALUES (1,1,'1','agent','s','first',1,'{}'), (1,2,'2','agent','s','next',2,'{}');
  `);
  const correct = (n: number, inlinePreview?: string, log = "entries") =>
    db.prepare(`UPDATE OR IGNORE ${log} SET attachments = ? WHERE thread = 1 AND n = ?`)
      .run(JSON.stringify([{ name: "a.html", path: "uploads/a.html", size: 3, inlinePreview }]), n);
  const readers = reader ? readersOf(data, reader) : null;
  return { db, correct, readers, close() { readers?.close(); store.close(); rmSync(data, { recursive: true, force: true }); } };
}

test("only committed attachment changes take a revision, until the thread is deleted", () => {
  const { db, correct, close } = fixture();
  try {
    const rows = () => db.prepare("SELECT rev,letter,n FROM attachment_changes ORDER BY rev").all().map((r) => ({ ...r }));
    db.exec("UPDATE entries SET attachments=attachments, text=text WHERE thread=1 AND n=1");
    assert.deepEqual(rows(), []);
    db.exec("BEGIN IMMEDIATE");
    correct(1, "one");
    assert.equal(rows().length, 1);
    db.exec("ROLLBACK");
    assert.deepEqual(rows(), []);
    correct(1, "one");
    correct(1, "one");
    correct(1, "two");
    correct(1, "two", "letters");
    assert.deepEqual(rows(), [{ rev: 2, letter: 0, n: 1 }, { rev: 3, letter: 1, n: 1 }]);
    db.exec("UPDATE OR REPLACE entries SET attachments=replace(attachments,'uploads/','shared/') WHERE thread=1 AND n=1");
    const kept = [{ rev: 3, letter: 1, n: 1 }, { rev: 4, letter: 0, n: 1 }];
    assert.deepEqual(rows(), kept);
    db.exec("DELETE FROM entries WHERE thread=1 AND n<1002; DELETE FROM letters WHERE thread=1 AND n<2");
    assert.deepEqual(rows(), kept);
    db.exec("DELETE FROM threads WHERE id=1");
    assert.deepEqual(rows(), []);
  } finally { close(); }
});

test("original rows, by revision, bounded even across sparse history and repeated corrections", { skip: binary === null ? "reader unavailable" : false }, async () => {
  const { db, readers, correct, close } = fixture(binary);
  assert.ok(readers);
  const viewer = { email: "lin@example.com", workspace: "w", home: true };
  const read = async (op: string, args: object) => JSON.parse(await readers.read(op, args, "en"));
  const args = { viewer, session: null, lang: "en" };
  const thread = () => read("thread", { viewer, id: "1", lang: "en" });
  const held = (list: { id: number }[]) => Object.fromEntries(list.map((r) => [r.id, digest(r)]));
  const page = (log: string, after: number, limit = 8) =>
    read(log, { viewer, thread: 1, params: [["revisedAfter", String(after)], ["limit", String(limit)]] });
  try {
    const before = await read("threads", args);
    assert.equal(before.length, 35);
    const original = await thread();
    assert.equal("entryRevision" in original || "letterRevision" in original, false);
    const ns = [900, 2, 710, 202, 1, 320, 80, 980, 30, 21];
    for (const n of ns) correct(n, "one");
    correct(2, "two");
    correct(1002, "two");
    correct(1, "two", "letters");
    const first = await page("entries", 0, 500);
    const current = await thread();
    const list = await read("threads", args);
    const delta = await read("changed", { op: "threads", args, id: "id", held: held(before) });
    assert.deepEqual([first.revisedThrough, current.entryRevision, current.letterRevision, delta.rows.length], [9, 12, 13, 1]);
    assert.deepEqual(delta.rows, [current]);
    assert.deepEqual(list.find((r: { id: number }) => r.id === 1), current);
    assert.equal(current.unread, original.unread);
    assert.equal(first.last, 1002);
    assert.deepEqual(first.entries.map((r: { n: number }) => r.n), [900, 710, 202, 1, 320, 80, 980, 30]);
    assert.equal(first.entries[0].attachments[0].path, "uploads/a.html");
    assert.equal(first.entries[0].attachments[0].inlinePreview, "one");
    correct(900);
    const next = await page("entries", first.revisedThrough);
    assert.deepEqual(next.entries.map((r: { n: number }) => r.n), [21, 2, 1002, 900]);
    assert.equal(next.entries[1].attachments[0].inlinePreview, "two");
    assert.equal(next.entries[2].attachments[0].inlinePreview, undefined);
    assert.equal(next.entries[3].attachments[0].inlinePreview, undefined);
    assert.equal(next.revisedThrough, 14);
    assert.deepEqual(await page("entries", 14), { entries: [], last: 1002, revisedThrough: 14 });
    const letters = await page("letters", 0);
    assert.deepEqual([letters.revisedThrough, letters.last, letters.letters.length, letters.letters[0].text], [13, 2, 1, "first"]);
    assert.equal(letters.letters[0].attachments[0].inlinePreview, undefined);
    const history = await read("entries", { viewer, thread: 1, params: { from: "900", to: "900" } });
    assert.deepEqual(history, { last: 1002, entries: [next.entries[3]] });
    assert.deepEqual((await page("entries", 0, 1)).entries, [first.entries[1]]);
    db.exec(`
      CREATE TEMP TABLE saved_entries AS SELECT * FROM entries WHERE thread=1 AND n<1002;
      CREATE TEMP TABLE saved_letters AS SELECT * FROM letters WHERE thread=1 AND n<2;
      DELETE FROM entries WHERE thread=1 AND n<1002;
      DELETE FROM letters WHERE thread=1 AND n<2;
      UPDATE threads SET cloud_evicted_at=1 WHERE id=1;
    `);
    for (const log of ["entries", "letters"]) await assert.rejects(page(log, 0), /cloud archived chat pending/);
    db.exec(`
      INSERT INTO entries SELECT * FROM saved_entries;
      INSERT INTO letters SELECT * FROM saved_letters;
      UPDATE threads SET cloud_evicted_at=NULL WHERE id=1;
    `);
    assert.deepEqual(await page("entries", first.revisedThrough), next);
    assert.deepEqual(await page("letters", 0), letters);
    await assert.rejects(page("entries", -1), /must be an integer/);
  } finally { close(); }
});

for (const log of ["entries", "letters"] as const) {
  test(`revised ${log} bound missing handover rows and advance past the missing tail`, { skip: binary === null ? "reader unavailable" : false }, async () => {
    const { db, readers, close } = fixture(binary);
    assert.ok(readers);
    const viewer = { email: "lin@example.com", workspace: "w", home: true };
    const page = async (after: number, limit = 8) => JSON.parse(await readers.read(log, {
      viewer, thread: 2, params: [["revisedAfter", String(after)], ["limit", String(limit)]],
    }, "en"));
    try {
      const insert = db.prepare(log === "entries"
        ? "INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES(2,?,'message','agent','s','body',1)"
        : "INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter) VALUES(2,?,?,'agent','s','body',1,'{}')");
      const update = db.prepare(`UPDATE ${log} SET attachments='[]' WHERE thread=2 AND n=?`);
      for (let n = 1; n <= 19; n++) {
        if (log === "entries") insert.run(n);
        else insert.run(n, String(n));
        update.run(n);
      }
      // A failed import removes its own rows, leaving the pre-existing thread and revisions.
      db.exec(`DELETE FROM ${log} WHERE thread=2 AND n BETWEEN 2 AND 17;
        DELETE FROM ${log} WHERE thread=2 AND n=19;
        UPDATE threads SET cloud_evicted_at=1 WHERE id=2;`);
      await assert.rejects(page(1), /cloud archived chat pending/);
      db.exec("UPDATE threads SET cloud_evicted_at=NULL WHERE id=2");
      const first = await page(0, 100);
      assert.deepEqual([first.last, first.revisedThrough, first.revisedMissing, first[log].map((r: { n: number }) => r.n)], [18, 8, 7, [1]]);
      assert.deepEqual(await page(8), { last: 18, [log]: [], revisedThrough: 16, revisedMissing: 8 });
      assert.deepEqual(await page(16, 1), { last: 18, [log]: [], revisedThrough: 17, revisedMissing: 1 });
      const next = await page(17, 1);
      assert.deepEqual([next.revisedThrough, next[log].length, next[log][0].n], [18, 1, 18]);
      assert.equal("revisedMissing" in next, false);
      assert.deepEqual(await page(16), { last: 18, [log]: next[log], revisedThrough: 19, revisedMissing: 2 });
      assert.deepEqual(await page(18), { last: 18, [log]: [], revisedThrough: 19, revisedMissing: 1 });
      assert.deepEqual(await page(19), { last: 18, [log]: [], revisedThrough: 19 });
      db.exec(`DELETE FROM ${log} WHERE thread=2`);
      assert.deepEqual(await page(18), { last: 0, [log]: [], revisedThrough: 19, revisedMissing: 1 });
    } finally { close(); }
  });
}
