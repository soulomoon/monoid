import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { archivePolicyIndexStep } from "./reference/backfill/archive-policy-index.ts";
import { PAGE_LETTER_KEYS, pageLetterGcNeedsWork, pageLetterGcStep, pageLetterReady,
  pageLetterStep } from "./reference/backfill/page-letter-index.ts";
import { installLegacySaid } from "../src/store/legacy-said-build.ts";
import { buildLegacyEntryLookups } from "../src/store/legacy-said-builder.ts";
import { Store } from "../src/store/store.ts";
import { given, settle, testClock } from "./hub-fakes.ts";

const MAX = "9223372036854775807";

function make(path = ":memory:", clock?: Store["clock"]) {
  const store = Store.open(path, null, clock), db = store.db;
  const thread = store.openThread("ember", "CHAT", "page-letters", null, null).id;
  const put = db.prepare(`INSERT INTO entries(thread,n,kind,letter,ts,author_kind,author,text,at)
    VALUES(?,?,?,?,?,'agent','worker','words',1)`);
  return { store, db, thread, put };
}

function finish(db: Store["db"], thread: number) {
  for (let i = 0; i < 100; i++) {
    const step = pageLetterStep(db, thread);
    assert.ok(step.visited <= 64);
    if (step.done) return;
  }
  assert.fail("letter lookup did not finish");
}

function keys(db: Store["db"], thread: number, before = MAX, limit = 100) {
  const token = pageLetterReady(db, thread);
  assert.ok(token, "the requested chat is prepared");
  return (db.prepare(PAGE_LETTER_KEYS).all(thread, token, before, limit) as { n: string }[]).map((r) => r.n);
}

for (const missingIndex of [false, true])
  test(`letter page keys are built in bounded batches${missingIndex ? " without the old index" : ""}`, () => {
    const { store, db, thread, put } = make();
    try {
      db.exec("BEGIN");
      for (let n = 1; n <= 150; n++) put.run(thread, n, n % 37 === 0 ? "message" : "edit", "old-letter", null);
      db.exec("COMMIT");
      if (missingIndex) db.exec("DROP INDEX entries_letters");
      assert.equal(pageLetterReady(db, thread), null);
      const first = pageLetterStep(db, thread);
      assert.deepEqual(first, { done: false, visited: 64 });
      // A writer can change both already visited and not-yet-visited keys while the scan is in progress.
      db.prepare("UPDATE entries SET kind='message' WHERE thread=? AND n IN (2,120)").run(thread);
      finish(db, thread);
      assert.deepEqual(keys(db, thread), ["148", "120", "111", "74", "37", "2"]);
      assert.deepEqual(keys(db, thread, "111", 2), ["74", "37"]);
    } finally { store.close(); }
  });

test("old writes, ignored inserts and replacement conflicts reconcile the actual letter messages", () => {
  const { store, db, thread, put } = make();
  try {
    put.run(thread, 1, "message", "letter", "one");
    put.run(thread, 2, "message", "letter", "two");
    put.run(thread, 3, "edit", "letter", "three");
    finish(db, thread);
    db.prepare(`INSERT OR IGNORE INTO entries(thread,n,kind,letter,author_kind,author,at)
      VALUES(?,3,'message','letter','agent','worker',1)`).run(thread);
    db.prepare(`INSERT OR REPLACE INTO entries(thread,n,kind,letter,ts,author_kind,author,at)
      VALUES(?,4,'edit','letter','one','agent','worker',1)`).run(thread);
    db.prepare(`INSERT OR REPLACE INTO entries(thread,n,kind,letter,author_kind,author,at)
      VALUES(?,2,'message',NULL,'agent','worker',1)`).run(thread);
    put.run(thread, 5, "message", "letter", "five");
    assert.deepEqual(keys(db, thread), ["5"]);
    finish(db, thread);
    assert.deepEqual(keys(db, thread), ["5"]);
  } finally { store.close(); }
});

test("a connection opened before the index tracks writes during preparation", () => {
  const dir = mkdtempSync(join(tmpdir(), "page-letter-old-writer-")), path = join(dir, "stillfail.db");
  const { store, db, thread, put } = make(path), old = new DatabaseSync(path);
  try {
    for (let n = 1; n <= 150; n++) put.run(thread, n, n === 1 ? "message" : "edit", "letter", `s${n}`);
    assert.deepEqual(pageLetterStep(db, thread), { done: false, visited: 64 });
    old.prepare("UPDATE entries SET kind='message' WHERE thread=? AND n IN (2,120)").run(thread);
    old.prepare(`INSERT OR REPLACE INTO entries(thread,n,kind,letter,ts,author_kind,author,at)
      VALUES(?,151,'edit','letter','s1','agent','worker',1)`).run(thread);
    finish(db, thread);
    assert.deepEqual(keys(db, thread), ["120", "2"]);
  } finally { old.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("nested writes and a replacement by rowid keep both chats' keys current", () => {
  const { store, db, thread, put } = make();
  try {
    const other = store.openThread("ember", "CHAT", "other-page-letters", null, null).id;
    put.run(thread, 1, "message", "letter", "one");
    put.run(other, 9, "message", "letter", "nine");
    finish(db, thread); finish(db, other);
    db.exec(`CREATE TRIGGER test_nested_page AFTER INSERT ON entries WHEN NEW.n=10 BEGIN
      UPDATE entries SET kind='edit' WHERE thread=NEW.thread AND n=1;
    END`);
    put.run(thread, 10, "message", "letter", "ten");
    const row = db.prepare("SELECT rowid AS id FROM entries WHERE thread=? AND n=9").get(other) as { id: number };
    db.prepare(`INSERT OR REPLACE INTO entries(rowid,thread,n,kind,letter,author_kind,author,at)
      VALUES(?,? ,11,'message','letter','agent','worker',1)`).run(row.id, thread);
    assert.deepEqual(keys(db, thread), ["11", "10"]);
    assert.deepEqual(keys(db, other), []);
  } finally { store.close(); }
});

test("one replacement marks every row displaced by n, ts and rowid", () => {
  const { store, db, thread, put } = make();
  try {
    const other = store.openThread("ember", "CHAT", "replace-victim", null, null).id;
    put.run(thread, 1, "message", "letter", "one");
    put.run(thread, 2, "message", "letter", "two");
    put.run(other, 3, "message", "letter", "three");
    finish(db, thread); finish(db, other);
    const row = db.prepare("SELECT rowid AS id FROM entries WHERE thread=? AND n=3").get(other) as { id: number };
    db.prepare(`INSERT OR REPLACE INTO entries(rowid,thread,n,kind,letter,ts,author_kind,author,at)
      VALUES(?,?,1,'edit','letter','two','agent','worker',1)`).run(row.id, thread);
    assert.deepEqual(keys(db, thread), []);
    assert.deepEqual(keys(db, other), []);
  } finally { store.close(); }
});

test("a large changed-key backlog is left to bounded reconciliation", () => {
  const { store, db, thread, put } = make();
  try {
    finish(db, thread);
    db.exec("BEGIN");
    for (let n = 1; n <= 65; n++) put.run(thread, n, "message", "letter", null);
    db.exec("COMMIT");
    assert.equal(pageLetterReady(db, thread), null);
    const step = pageLetterStep(db, thread);
    assert.deepEqual(step, { done: true, visited: 64 });
    assert.equal(keys(db, thread).length, 65);
  } finally { store.close(); }
});

test("64-bit letter keys stay numeric and retain their exact value", () => {
  const { store, db, thread } = make();
  try {
    db.prepare(`INSERT INTO entries(thread,n,kind,letter,author_kind,author,at)
      VALUES(?,9007199254740993,'message','letter','agent','worker',1),
            (?,9007199254740995,'message','letter','agent','worker',1)`).run(thread, thread);
    finish(db, thread);
    assert.deepEqual(keys(db, thread), ["9007199254740995", "9007199254740993"]);
    assert.deepEqual(keys(db, thread, "9007199254740995"), ["9007199254740993"]);
  } finally { store.close(); }
});

test("a removed trigger invalidates the old scope and reclaims its rows in bounded batches", () => {
  const { store, db, thread, put } = make();
  try {
    for (let n = 1; n <= 150; n++) put.run(thread, n, "message", "letter", null);
    finish(db, thread);
    db.exec("DROP TRIGGER page_letter_delete");
    db.prepare("DELETE FROM entries WHERE thread=? AND n=1").run(thread);
    assert.equal(pageLetterReady(db, thread), null);
    finish(db, thread);
    assert.equal(keys(db, thread, MAX, 200).length, 149);
    assert.equal(pageLetterGcNeedsWork(db), true);
    let calls = 0;
    while (pageLetterGcNeedsWork(db)) {
      assert.ok(pageLetterGcStep(db).visited <= 64);
      assert.ok(++calls < 20);
    }
    assert.equal((db.prepare("SELECT count(*) AS n FROM page_letter_rows").get() as { n: number }).n, 149);
  } finally { store.close(); }
});

test("deleting and recreating a thread isolates and gradually reclaims its former keys", () => {
  const { store, db, thread, put } = make();
  try {
    for (let n = 1; n <= 150; n++) put.run(thread, n, "message", "letter", null);
    finish(db, thread);
    db.prepare("DELETE FROM entries WHERE thread=?").run(thread);
    db.prepare("DELETE FROM threads WHERE id=?").run(thread);
    db.prepare(`INSERT INTO threads(id,surface,channel,thread_ts,created_at) VALUES(?,'ember','CHAT','recreated',1)`).run(thread);
    put.run(thread, 1, "message", "letter", null);
    finish(db, thread);
    assert.deepEqual(keys(db, thread), ["1"]);
    let calls = 0;
    while (pageLetterGcNeedsWork(db)) {
      assert.ok(pageLetterGcStep(db).visited <= 64);
      assert.ok(++calls < 20);
    }
    assert.equal((db.prepare("SELECT count(*) AS n FROM page_letter_rows").get() as { n: number }).n, 1);
  } finally { store.close(); }
});

test("the background builder reclaims deleted scopes after handover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-letter-gc-worker-"));
  const time = testClock();
  const path = join(dir, "stillfail.db");
  const { store, db, thread, put } = make(path, time.clock);
  const previous = Promise.withResolvers<void>();
  const started = Promise.withResolvers<Backfill>(), ended = Promise.withResolvers<void>();
  const pending: unknown[] = [];
  class Backfill extends EventEmitter {
    readonly threadId = 1;
    postMessage(message: unknown) { pending.push(message); }
    unref() {}
    async terminate() { this.emit("exit", 0); ended.resolve(); return 0; }
  }
  let worker: Backfill | null = null;
  const builder = buildLegacyEntryLookups(store, previous.promise, "controlled", (binary, args, priority, pause) => {
    assert.equal(binary, "controlled");
    assert.deepEqual(args, ["--builder", "session-backfill", "--db", db.location()]);
    assert.equal(priority, store.backfillPriority);
    assert.equal(pause, 20);
    worker = new Backfill(); started.resolve(worker); return worker;
  });
  try {
    for (let n = 1; n <= 150; n++) put.run(thread, n, "message", "letter", null);
    finish(db, thread);
    db.prepare("DELETE FROM entries WHERE thread=?").run(thread);
    db.prepare("DELETE FROM threads WHERE id=?").run(thread);
    assert.equal(pageLetterGcNeedsWork(db), true);
    builder.wake();
    await settle();
    await time.adjust(10_000);
    assert.equal(worker, null, "neither a wake nor periodic maintenance starts before handover");
    assert.equal(pageLetterGcNeedsWork(db), true);
    previous.resolve();
    const running = await given(started.promise, "the lookup worker starts after handover");
    // The native batches are held to these same steps in mb-legacy-rest.test.ts. Here the test decides when each
    // response arrives, including a long pause after the worker starts, rather than racing a background process.
    await time.adjust(60_000);
    assert.equal(pageLetterGcNeedsWork(db), true, "time passing does not complete an unanswered batch");
    let batches = 0;
    while (pending.length > 0) {
      assert.deepEqual(pending.shift(), { kind: "page-letter-gc" });
      assert.ok(++batches < 20, "the bounded cleanup finishes");
      running.emit("message", pageLetterGcStep(db));
    }
    await given(ended.promise, "the builder releases its completed worker");
    assert.ok(batches > 1, "multiple bounded batches are scheduled");
    assert.equal(pageLetterGcNeedsWork(db), false);
  } finally { previous.resolve(); await builder.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("idle page-letter cleanup does not probe the database for ordinary message events", async () => {
  const { store, db, thread } = make();
  let checking = false, probes = 0;
  const observedDb = new Proxy(db, { get(target, property) {
    if (property === "prepare") return (sql: string) => {
      if (checking && sql === "PRAGMA schema_version") probes++;
      return target.prepare(sql);
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const observedStore = new Proxy(store, { get(target, property) {
    if (property === "db") return observedDb;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const builder = buildLegacyEntryLookups(observedStore, Promise.resolve());
  try {
    await builder.ready;
    await new Promise((resolve) => setTimeout(resolve, 30));
    checking = true;
    for (let n = 1; n <= 5; n++)
      store.insertMessage({ thread, ts: `${n}`, authorKind: "agent", author: "worker", text: "words" });
    assert.equal(probes, 0);
  } finally { await builder.close(); store.close(); }
});

test("idle page-letter cleanup backs off periodic probes to 5 minutes while local thread deletion still wakes immediately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-letter-gc-backoff-"));
  const time = testClock();
  const path = join(dir, "stillfail.db");
  const { store, db, thread, put } = make(path, time.clock);
  let checking = false, probes = 0;
  const observedDb = new Proxy(db, { get(target, property) {
    if (property === "prepare") return (sql: string) => {
      if (checking && sql === "PRAGMA schema_version") probes++;
      return target.prepare(sql);
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const observedStore = new Proxy(store, { get(target, property) {
    if (property === "db") return observedDb;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  class Backfill extends EventEmitter {
    readonly threadId = 1;
    readonly pending: unknown[] = [];
    readonly ended = Promise.withResolvers<void>();
    postMessage(message: unknown) { this.pending.push(message); }
    unref() {}
    async terminate() { this.emit("exit", 0); this.ended.resolve(); return 0; }
  }
  const workers: Backfill[] = [];
  const builder = buildLegacyEntryLookups(observedStore, Promise.resolve(), "controlled", () => {
    const worker = new Backfill();
    workers.push(worker);
    return worker;
  });
  const drainGc = async (worker: Backfill) => {
    let batches = 0;
    while (worker.pending.length > 0) {
      assert.deepEqual(worker.pending.shift(), { kind: "page-letter-gc" });
      assert.ok(++batches < 20);
      worker.emit("message", pageLetterGcStep(db));
    }
    await given(worker.ended.promise, "the page-letter-gc worker exits after draining");
  };
  try {
    await builder.ready;
    await settle();
    checking = true;
    await time.adjust(4 * 60_000);
    assert.equal(probes, 0, "no periodic PRAGMA schema_version probe runs before the 5-minute interval");
    assert.equal(workers.length, 0);

    // Local session deletion emits threadRemoved and wakes GC immediately without waiting for the 5-minute timer.
    store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "s1", createdAt: 1, lastActiveAt: 1 });
    store.joinThread(thread, "s1", "chat");
    for (let n = 1; n <= 10; n++) put.run(thread, n, "message", "letter", null);
    finish(db, thread);
    store.deleteSession("s1");
    await settle();
    assert.equal(workers.length, 1, "threadRemoved wakes page-letter-gc immediately");
    await drainGc(workers[0]!);
    assert.equal(pageLetterGcNeedsWork(db), false);

    // Out-of-process thread deletion (no Store change event) is still caught at the 5-minute periodic check.
    const other = store.openThread("ember", "CHAT", "out-of-process-gc", null, null).id;
    for (let n = 1; n <= 10; n++) put.run(other, n, "message", "letter", null);
    finish(db, other);
    db.prepare("DELETE FROM entries WHERE thread=?").run(other);
    db.prepare("DELETE FROM threads WHERE id=?").run(other);
    assert.equal(pageLetterGcNeedsWork(db), true);
    probes = 0;
    await time.adjust(59_000);
    assert.equal(probes, 0, "still quiet before the 5-minute tick");
    assert.equal(workers.length, 1);
    await time.adjust(1_000);
    assert.ok(probes > 0, "periodic probe fires at 5 minutes");
    assert.equal(workers.length, 2, "out-of-process garbage is picked up at the 5-minute tick");
    await drainGc(workers[1]!);
    assert.equal(pageLetterGcNeedsWork(db), false);
  } finally { await builder.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("periodic probes stay at 5 s while another lookup is active and back off once non-GC lookups retire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "page-letter-gc-retire-"));
  const time = testClock();
  const path = join(dir, "stillfail.db");
  // Seed a store with a retiring non-GC lookup (`legacy-policy`) alongside `page-letter-gc`.
  {
    const seed = Store.open(path);
    try {
      const putPolicy = seed.db.prepare("INSERT INTO archive_policy(at,policy,author,summary,ws) VALUES(?,?,?,?,?)");
      for (let n = 1; n <= 70; n++) putPolicy.run(n, JSON.stringify({ version: n }), '{"kind":"agent"}', `change ${n}`, "ws1");
      seed.db.exec("DROP INDEX archive_policy_by_ws");
    } finally { seed.close(); }
  }
  const store = Store.open(path, null, time.clock), db = store.db;
  let checking = false, probes = 0;
  const observedDb = new Proxy(db, { get(target, property) {
    if (property === "prepare") return (sql: string) => {
      if (checking && sql === "PRAGMA schema_version") probes++;
      return target.prepare(sql);
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const observedStore = new Proxy(store, { get(target, property) {
    if (property === "db") return observedDb;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  class Backfill extends EventEmitter {
    readonly threadId = 1;
    readonly pending: unknown[] = [];
    readonly ended = Promise.withResolvers<void>();
    postMessage(message: unknown) { this.pending.push(message); }
    unref() {}
    async terminate() { this.emit("exit", 0); this.ended.resolve(); return 0; }
  }
  const workers: Backfill[] = [];
  const builder = buildLegacyEntryLookups(observedStore, Promise.resolve(), "controlled", () => {
    const worker = new Backfill();
    workers.push(worker);
    return worker;
  });
  try {
    await settle();
    assert.equal(workers.length, 1);
    const worker = workers[0]!;
    while (worker.pending.length > 0) {
      assert.deepEqual(worker.pending.shift(), { kind: "legacy-policy" });
      worker.emit("message", archivePolicyIndexStep(db));
    }
    await given(worker.ended.promise, "legacy-policy finishes and retires");
    await builder.ready;
    checking = true;
    await time.adjust(4 * 60_000);
    assert.equal(probes, 0, "once legacy-policy retires, periodic interval backs off from 5 s to 5 min");
    await time.adjust(60_000);
    assert.ok(probes > 0, "backed-off periodic probe still runs at 5 minutes");
  } finally { await builder.close(); store.close(); }

  // With a non-retiring legacy lookup present (`legacy-said`), periodic probes stay at 5 s.
  const store2 = Store.open(path, null, time.clock), db2 = store2.db;
  installLegacySaid(db2);
  db2.prepare("UPDATE legacy_said_meta SET scanned=1 WHERE id=1").run();
  let checking2 = false, probes2 = 0;
  const observedDb2 = new Proxy(db2, { get(target, property) {
    if (property === "prepare") return (sql: string) => {
      if (checking2 && sql === "PRAGMA schema_version") probes2++;
      return target.prepare(sql);
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const observedStore2 = new Proxy(store2, { get(target, property) {
    if (property === "db") return observedDb2;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const builder2 = buildLegacyEntryLookups(observedStore2, Promise.resolve(), "controlled", () => new Backfill());
  try {
    await builder2.ready;
    await settle();
    checking2 = true;
    await time.adjust(5_000);
    assert.ok(probes2 > 0, "periodic probe remains 5 s while legacy-said is active");
  } finally { await builder2.close(); store2.close(); rmSync(dir, { recursive: true, force: true }); }
});
