// Exercise the durable cursor and both read paths on an older on-disk database.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { ENTRY_THING_FILL_KEY, ENTRY_THING_PRED, ENTRY_THING_ROWS, entryThingStep, openEntryThings } from "../src/db/entry-things.ts";
import { migrate, readSchemaSnapshot } from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";

for (const legacy of [false, true]) test(`entry things resumes after rollback and reopen (legacy index ${legacy})`, ctx => {
  const dir = mkdtempSync(join(tmpdir(), "entry-thing-"));
  const file = join(dir, "account.sqlite");
  let sql = NodeSql.file(file);
  const marker = () => sql.all("SELECT value FROM meta WHERE key = ?", [ENTRY_THING_FILL_KEY])[0]?.[0];
  const open = (readOnly: boolean) => openEntryThings(sql, readSchemaSnapshot(sql), readOnly, marker() !== undefined);
  try {
    migrate(sql);
    sql.exec("WITH RECURSIVE r(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM r WHERE n<20000) INSERT INTO entry SELECT 's', 1, n, json_object('text',CASE WHEN n%1000=0 THEN 'https://a' ELSE 'p' END) FROM r");
    if (legacy) sql.exec(`CREATE INDEX entry_things ON entry (station,thread,n) WHERE ${ENTRY_THING_PRED}`);
    const changed = () => sql.all("SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version)");
    const before = changed();
    assert.equal(open(true), false);
    assert.deepEqual(changed(), before);
    sql.exec("BEGIN IMMEDIATE");
    assert.throws(() => open(false));
    sql.exec("ROLLBACK"); // The failed BEGIN did not roll back the caller's transaction.
    assert.equal(open(false), false);
    assert.equal(marker(), "1");
    let committedMs = 0;
    let dropIndexMs = 0;
    function measureDrop() {
      const exec = sql.exec.bind(sql);
      sql.exec = query => {
        const t = performance.now();
        exec(query);
        if (query === "DROP INDEX IF EXISTS entry_things") dropIndexMs += performance.now() - t;
      };
    }
    const step = (rollback = false) => {
      const t = performance.now();
      sql.exec("BEGIN IMMEDIATE");
      const more = entryThingStep(sql, legacy ? 8 : 256, legacy);
      sql.exec(rollback ? "ROLLBACK" : "COMMIT");
      if (!rollback) committedMs += performance.now() - t;
      return more;
    };
    assert.equal(step(true), true);
    assert.equal(marker(), "1");
    assert.equal(step(), true);
    const checkpoint = marker();
    sql.close();
    sql = NodeSql.file(file);
    measureDrop();
    const start = changed();
    assert.equal(open(false), false);
    assert.equal(open(true), false);
    assert.deepEqual(changed(), start);
    assert.equal(marker(), checkpoint);
    sql.exec("PRAGMA recursive_triggers = OFF");
    for (const n of [8, 19000]) {
      sql.run("DELETE FROM entry WHERE station='s' AND thread=1 AND n BETWEEN ? AND ?", [n, n+4]);
      for (let i = n; i <= n+4; i++)
        sql.run("INSERT INTO entry VALUES ('s',1,?,?)", [i, JSON.stringify({ text: i === n ? "" : "https://a" })]);
      sql.run("UPDATE entry SET json=? WHERE n=? AND station='s' AND thread=1", ['{"kind":"edit"}', n]);
      sql.run("UPDATE entry SET json='{}' WHERE n=? AND station='s' AND thread=1", [n+1]);
      sql.run("DELETE FROM entry WHERE n=? AND station='s' AND thread=1", [n+2]);
      sql.run("INSERT OR REPLACE INTO entry VALUES ('s',1,?,'{}')", [n+3]);
    }
    const began = performance.now();
    let longest = 0, drop = 0, pages = 0;
    for (;;) {
      const t = performance.now();
      const more = step();
      const elapsed = performance.now() - t;
      longest = Math.max(longest, elapsed);
      pages++;
      if (!more) { drop = elapsed; break; }
    }
    ctx.diagnostic(JSON.stringify({ legacy, entries: 20000, pagesAfterReopen: pages, committedMigrationMs: committedMs, dropIndexMs, migrationAfterReopenMs: performance.now() - began, longestMs: longest, finalStepIncludingDropMs: drop }));
    assert.equal(marker(), undefined);
    assert.equal(readSchemaSnapshot(sql).indexes.has("entry_things"), false);
    assert.deepEqual(sql.all(ENTRY_THING_ROWS, ["s", 1, 1, 20000]), sql.all(`SELECT n,json FROM entry WHERE station='s' AND thread=1 AND (${ENTRY_THING_PRED}) ORDER BY n`));
    sql.exec(`INSERT OR REPLACE INTO entry VALUES ('s',2,9,'{}'),('s',2,10,'{"kind":"edit"}')`);
    sql.exec("UPDATE OR REPLACE entry SET n=10 WHERE station='s' AND thread=2 AND n=9");
    assert.deepEqual(sql.all("SELECT n FROM entry_thing WHERE station='s' AND thread=2"), []);
    sql.exec("DELETE FROM entry WHERE station='s' AND thread=2 AND n=10");
    assert.deepEqual(sql.all("SELECT station,thread,n FROM entry_thing ORDER BY station,thread,n"),
      sql.all(`SELECT station,thread,n FROM entry WHERE ${ENTRY_THING_PRED} ORDER BY station,thread,n`));
    const steady = changed();
    assert.equal(open(false), true);
    assert.equal(open(true), true);
    assert.deepEqual(changed(), steady);
    sql.exec("DROP TRIGGER entry_thing_drop");
    const incomplete = changed();
    assert.equal(open(true), false);
    assert.deepEqual(changed(), incomplete);
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the core answers a foreground subscription after the first entry.things page", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { Core } = await import("../src/core.ts");
  const { dbName } = await import("../src/data.ts");
  const { HostWire } = await import("../src/station/wire.ts");
  const { base, stationHost } = await import("./station-fixture.ts");
  const { subscribe } = await import("./helpers.ts");
  const { host } = stationHost(base());
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  migrate(sql);
  sql.exec("WITH RECURSIVE r(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM r WHERE n<20000) INSERT INTO entry SELECT 'ws/st',1,n,'{}' FROM r");
  host.openDbHook = name => name === dbName("s1") ? sql : null;
  const core = await Core.create(host, { clock: host.time.clock, wire: () => new HostWire(host) });
  try {
    const ui = core.connect();
    let pages = 0;
    let answered = 0;
    const run = sql.run.bind(sql);
    sql.run = (q, params) => {
      const n = run(q, params);
      if (q === "UPDATE meta SET value = ? WHERE key = ?" && params?.[1] === ENTRY_THING_FILL_KEY) {
        pages++;
        if (pages === 1) queueMicrotask(() => subscribe(core, ui, 42, { topic: "status", workspace: "ws" }));
      }
      return n;
    };
    const emit = host.emit.bind(host);
    host.emit = (ui, message) => {
      if ("id" in message && message.id === 42 && "value" in message && !answered) answered = pages;
      emit(ui, message);
    };
    subscribe(core, ui, 41, { topic: "status" });
    await host.time.pass(5000, 10);
    assert.equal(answered, 1);
    assert.ok(pages > 1);
    assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [ENTRY_THING_FILL_KEY]), []);
  } finally {
    core.close();
    raw.close();
  }
});
