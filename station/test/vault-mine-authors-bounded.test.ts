// The sessions whose agents wrote in a chat (store/agent-writers.ts, vault/mine.ts `ownChat`): other sessions alone,
// what is said there and its letters both, at most as many as asked, each name one seek in agent_writers' key whatever
// the chat's length; on an older store, none until the background backfill (`agent-writers-said`,
// `agent-writers-letters`, stillfail-pion's builders_legacy) has copied what was there before.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { test } from "node:test";
import { AGENT_THREADS, AGENT_WRITER_NEXT, AGENT_WRITERS_SCHEMA, agentWriters, agentWritersReady, BATCH } from "../src/store/agent-writers.ts";
import { buildAgentWriters } from "../src/store/legacy-said-builder.ts";
import { Store } from "../src/store/store.ts";

const join_ = (db: DatabaseSync, thread: number, session: string) =>
  db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, '', 0)").run(thread, session);
const say = (db: DatabaseSync, thread: number, n: number, kind: string, authorKind: string, author: string) =>
  db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, at) VALUES (?, ?, ?, ?, ?, 0)").run(thread, n, kind, authorKind, author);
const letter = (db: DatabaseSync, thread: number, n: number, author: string) =>
  db.prepare("INSERT INTO letters (thread, n, ts, author_kind, author, text, at, letter) VALUES (?, ?, ?, 'agent', ?, '', 0, '')").run(thread, n, `l${thread}.${n}`, author);

function withDir(f: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-writers-"));
    try { await f(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

/// `db` whose AGENT_WRITER_NEXT reads are counted.
function counted(db: DatabaseSync): { db: DatabaseSync; seeks: () => number } {
  let n = 0;
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key !== "prepare") { const v = Reflect.get(target, key); return typeof v === "function" ? v.bind(target) : v; }
      return (sql: string) => {
        const st = target.prepare(sql);
        if (sql !== AGENT_WRITER_NEXT) return st;
        return new Proxy(st, { get(s, k) {
          const v = Reflect.get(s, k);
          if (k === "get") return (...args: unknown[]) => { n++; return (v as StatementSync["get"]).apply(s, args as never); };
          return typeof v === "function" ? v.bind(s) : v;
        } });
      };
    },
  });
  return { db: proxy, seeks: () => n };
}

test("other sessions' agents, in what is said and in letters, once each, as many as asked", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    join_(db, 1, "s"); join_(db, 2, "s"); join_(db, 3, "other");
    say(db, 1, 1, "message", "person", "alice@x.com");
    say(db, 1, 2, "message", "agent", "s");
    say(db, 1, 3, "message", "agent", "opener");
    say(db, 1, 4, "notice", "agent", "not-said");
    say(db, 2, 1, "message", "agent", "opener");
    say(db, 3, 1, "message", "agent", "elsewhere");
    letter(db, 1, 1, "s");
    letter(db, 2, 1, "st-other/theirs");
    letter(db, 2, 2, "writer");
    assert.ok(agentWritersReady(db));
    assert.deepEqual(agentWriters(db, "s", 9), ["opener", "st-other/theirs", "writer"]);
    assert.deepEqual(store.agentAuthors("s", 9), ["opener", "st-other/theirs", "writer"]);
    assert.equal(agentWriters(db, "s", 2)!.length, 2);
    // A session in more chats than asked for: no answer (not the owner's own).
    for (let t = 10; t < 20; t++) join_(db, t, "many");
    assert.equal(agentWriters(db, "many", 9), null);
  } finally { store.close(); }
});

test("each name is one seek in agent_writers' key, with no sort and no scan, however long the chat grows", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    join_(db, 1, "s");
    const plan = (sql: string, ...args: unknown[]) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args as never[]) as { detail: string }[]).map((r) => r.detail).join("\n");
    const next = plan(AGENT_WRITER_NEXT, 1, "");
    assert.match(next, /SEARCH agent_writers USING PRIMARY KEY \(thread=\? AND author>\?\)/, next);
    assert.doesNotMatch(next, /TEMP B-TREE|SCAN/, next);
    const threads = plan(AGENT_THREADS, "s", 9);
    assert.match(threads, /USING (COVERING )?INDEX thread_sessions_session/, threads);
    const seeksAt = (messages: number) => {
      const from = (db.prepare("SELECT COALESCE(MAX(n), 0) AS n FROM entries WHERE thread = 1").get() as { n: number }).n;
      db.exec("BEGIN");
      for (let i = 1; i <= messages; i++) say(db, 1, from + i, "message", "agent", ["a1", "s", "z9"][i % 3]!);
      db.exec("COMMIT");
      const c = counted(db);
      assert.deepEqual(agentWriters(c.db, "s", 9), ["a1", "z9"]);
      return c.seeks();
    };
    const few = seeksAt(30), many = seeksAt(2_000);
    assert.equal(few, 4, "a1, s, z9, then none");
    assert.equal(many, few, "as many seeks for 2 000 more messages");
    // Past `most` names: no more than most + 2 seeks in the chat.
    db.exec("BEGIN");
    for (let i = 0; i < 50; i++) say(db, 1, 100_000 + i, "message", "agent", `w${String(i).padStart(2, "0")}`);
    db.exec("COMMIT");
    const c = counted(db);
    assert.equal(agentWriters(c.db, "s", 9)!.length, 9);
    assert.ok(c.seeks() <= 11, `${c.seeks()} seeks`);
  } finally { store.close(); }
});

test("kept by every write: a message or letter added, changed, moved or deleted", () => {
  const store = Store.open(":memory:");
  try {
    const db = store.db;
    join_(db, 1, "s");
    say(db, 1, 1, "message", "agent", "a1");
    say(db, 1, 2, "message", "person", "bob@x.com");
    letter(db, 1, 1, "m5");
    assert.deepEqual(agentWriters(db, "s", 9), ["a1", "m5"]);
    db.prepare("UPDATE entries SET author_kind = 'agent', author = 'b2' WHERE thread = 1 AND n = 2").run();
    db.prepare("UPDATE entries SET kind = 'notice' WHERE thread = 1 AND n = 1").run();
    db.prepare("UPDATE letters SET thread = 2 WHERE thread = 1").run();
    assert.deepEqual(agentWriters(db, "s", 9), ["b2"]);
    db.prepare("DELETE FROM entries WHERE thread = 1").run();
    assert.deepEqual(agentWriters(db, "s", 9), []);
  } finally { store.close(); }
});

test("an older store: no answer until the background backfill has copied its messages and letters, then the same", withDir(async (dir) => {
  const path = join(dir, "stillfail.db");
  const old = Store.open(path);
  try {
    join_(old.db, 1, "s");
    old.db.exec("BEGIN");
    for (let i = 0; i < 3 * BATCH; i++) say(old.db, 1, i, "message", "agent", ["a1", "s", "z9"][i % 3]!);
    for (let i = 0; i < 2 * BATCH; i++) letter(old.db, 1, i, "m5");
    old.db.exec("COMMIT");
    // As a store from before agent_writers.
    old.db.exec(`DROP TABLE agent_writers; DROP TABLE agent_writers_said_meta; DROP TABLE agent_writers_letters_meta;
      ${["said", "letters"].flatMap((s) => ["add", "drop", "change"].map((t) => `DROP TRIGGER agent_writers_${s}_${t};`)).join(" ")}`);
  } finally { old.close(); }
  const store = Store.open(path);
  let builder: ReturnType<typeof buildAgentWriters> | null = null;
  try {
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM agent_writers").get() as { n: number }).n, 0, "nothing copied at open");
    assert.equal(agentWritersReady(store.db), false);
    assert.equal(store.agentAuthors("s", 9), null, "no answer: not the owner's own");
    // Written while it is copied: kept by the triggers.
    say(store.db, 1, 10_000, "message", "agent", "b2");
    const previous = Promise.withResolvers<void>();
    builder = buildAgentWriters(store, previous.promise);
    previous.resolve();
    assert.equal(await builder.ready, true);
    assert.equal(agentWritersReady(store.db), true);
    assert.deepEqual(store.agentAuthors("s", 9), ["a1", "b2", "m5", "z9"]);
  } finally {
    await builder?.close();
    store.close();
  }
}));

test("the same statements as the Pion station's (station_store agent_writers.pion)", () => {
  const pion = readFileSync(new URL("../../pion/station-main/packages/station_store/src/agent_writers.pion", import.meta.url), "utf8");
  const body = pion.slice(pion.indexOf("pub fn agent_writers_schema"), pion.indexOf("pub let AGENT_WRITERS_SAID_PUT_SQL"));
  const strings = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\"/g, '"'));
  assert.deepEqual(strings, [...AGENT_WRITERS_SCHEMA]);
  for (const sql of [AGENT_THREADS, AGENT_WRITER_NEXT]) assert.ok(pion.includes(`"${sql}"`), sql);
});
