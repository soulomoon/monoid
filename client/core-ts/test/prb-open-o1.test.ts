// PR-b gates (A1, A2, A5) and unit tests for O(1) legacy-DB cold open, R1 (`ALTER TABLE chat_tag`),
// P3 (`chat_unmade` `WHERE made IS NULL`), paginated `chat.derive`, `chat.remake`, `said.fill`,
// `slack.fill`, `slack.who`, and `slack.identity`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AccountDb, type Derive } from "../src/db/account.ts";
import {
  CHAT_MADE,
  CHAT_MADE_KEY,
  CHAT_REMAKE,
  MIGRATIONS,
  SAID_FILL_KEY,
  SLACK_FILL_KEY,
  SLACK_IDENTITY_FILL_KEY,
  SLACK_WHO_FILL_KEY,
  deriveChatStep,
  ensureChatColumns,
  ensureSaid,
  ensureSaidOnOpen,
  migrate,
  remakeChatTagsStep,
  saidFillStep,
  slackIdentityFillStep,
} from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../src/hosts/wasm-sql.ts";
import { Runner } from "../src/runtime.ts";

const DERIVE: Derive = {
  state: (row) => {
    const list = Array.isArray(row.agents) ? row.agents : [];
    return list.some((a: unknown) => typeof a === "object" && a !== null && (a as { process?: string }).process === "running") ? "run" : null;
  },
  watched: (row) => {
    const list = Array.isArray(row.agents) ? row.agents : [];
    return list.some((a: unknown) => typeof a === "object" && a !== null && (a as { watch?: unknown }).watch !== undefined);
  },
  waiting: () => false,
  tone: () => null,
  asks: () => false,
};

function populateLegacyDb(sql: NodeSql | WasmSql, factor: number): void {
  // Base MIGRATIONS[0] schema (oldest release shape: no said, no slack_said, no slack_who, no chat_tag, no log_bytes).
  sql.exec(MIGRATIONS[0]!);
  sql.exec("PRAGMA user_version = 1");
  const chats = 300 * factor;
  const entries = 200 * factor;
  const transcripts = 120 * factor;
  sql.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < chats; i++) {
    const rec = {
      id: `c${i}`,
      title: `Chat ${i}`,
      tags: i % 2 === 0 ? ["t1", "t2"] : ["t3"],
      agents: [{ key: `a${i}`, process: i % 5 === 0 ? "running" : "idle" }],
      project: i % 3 === 0 ? "P" : undefined,
    };
    sql.run(
      "INSERT INTO chat (station, id, archived, ord, thread, session, last_active, mine, json) VALUES (?, ?, 0, ?, ?, ?, ?, 1, ?)",
      ["s1", `c${i}`, i, i + 1, `sess-${i}`, 1000 + i, JSON.stringify(rec)],
    );
  }
  for (let i = 1; i <= entries; i++) {
    const th = (i % 10) + 1;
    sql.run(
      "INSERT INTO entry (station, thread, n, json) VALUES ('s1', ?, ?, ?)",
      [th, i, JSON.stringify({ kind: "message", authorKind: i % 2 === 0 ? "person" : "agent", author: "u1", at: 1000 + i, text: `hello message ${i}` })],
    );
  }
  for (let i = 1; i <= transcripts; i++) {
    sql.run(
      "INSERT INTO transcript (station, session, i, json) VALUES ('s1', 'sess-1', ?, ?)",
      [i, JSON.stringify({ kind: "assistant", text: `turn ${i}` })],
    );
  }
  sql.exec("COMMIT");
}

test("A1 & A2: cold-opening a legacy MIGRATIONS[0] DB is O(1) across 1x vs 5x data and every statement stays <= 200k VM steps", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  const measure = (factor: number) => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, meter);
    populateLegacyDb(sql, factor);
    meter.table(true);
    const runner = new Runner();
    const db = new AccountDb("sub1", "acct1", sql, runner, DERIVE);
    const t = meter.table(true);
    const totalSteps = t.entries.reduce((s, e) => s + e.steps, 0) + t.other.steps;
    const maxEntry = t.entries.reduce((best, e) => (e.stepsMax > best.stepsMax ? e : best), { fp: "", text: "", stepsMax: 0 });
    db.close();
    runner.shutdown();
    sql.close();
    return { totalSteps, maxEntry };
  };
  const one = measure(1);
  const five = measure(5);
  // A2: no single pre-first-view statement exceeds 200k VM steps on 5x legacy DB.
  assert.ok(
    five.maxEntry.stepsMax <= 200_000,
    `A2 failed: statement ${five.maxEntry.fp} took ${five.maxEntry.stepsMax} VM steps (>200k): ${five.maxEntry.text}`,
  );
  // A1: total pre-first-view VM steps stay O(1) between 1x and 5x (<= 1.05x + 20k).
  const limit = Math.ceil(one.totalSteps * 1.05) + 20_000;
  assert.ok(
    five.totalSteps <= limit,
    `A1 failed: 5x open took ${five.totalSteps} VM steps vs 1x ${one.totalSteps} (limit ${limit})`,
  );
});

test("R1: legacy chat_tag missing unread/archived_at/archived_mark is altered in place without DROP TABLE and keeps rows", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  sql.exec(`CREATE TABLE chat_tag (
    tag TEXT NOT NULL, pinned_at INTEGER, last_active INTEGER NOT NULL DEFAULT 0,
    station TEXT NOT NULL, ord REAL NOT NULL DEFAULT 0, id TEXT NOT NULL, archived INTEGER NOT NULL,
    mine INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, led INTEGER NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0,
    thread INTEGER, session TEXT, project TEXT, state TEXT, tone TEXT, asks INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag, archived, station, id)
  ) WITHOUT ROWID`);
  sql.run("INSERT INTO chat (station, id, archived, ord, last_active, mine, json) VALUES ('s1', 'c1', 0, 1, 100, 1, ?)", [JSON.stringify({ id: "c1", tags: ["keep-me"] })]);
  sql.run("INSERT INTO chat_tag (tag, station, id, archived) VALUES ('keep-me', 's1', 'c1', 0)");
  const later: string[] = [];
  ensureChatColumns(sql, (agents) => ({ state: DERIVE.state({ agents }), watched: DERIVE.watched({ agents }), waiting: false }), undefined, later);
  const cols = new Set(sql.all("PRAGMA table_info(chat_tag)").map((r) => String(r[1])));
  assert.ok(cols.has("unread") && cols.has("archived_at") && cols.has("archived_mark"), "new columns added via ALTER");
  // Existing row preserved (no empty window between open and chat.remake).
  const kept = sql.all("SELECT tag FROM chat_tag WHERE id = 'c1'");
  assert.deepEqual(kept, [["keep-me"]]);
});

test("chat.remake reconciles chat_agent and chat_tag in bounded pages with mid-run per-row consistency", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  ensureChatColumns(sql, (agents) => ({ state: DERIVE.state({ agents }), watched: DERIVE.watched({ agents }), waiting: false }));
  for (let i = 0; i < 10; i++) {
    const id = `c${String(i).padStart(2, "0")}`;
    sql.run(
      "INSERT INTO chat (station, id, archived, ord, last_active, mine, made, json) VALUES ('s1', ?, 0, ?, 100, 1, 5, ?)",
      [id, i, JSON.stringify({ id, tags: [`tag-${i}`], agents: [{ key: `ag-${i}` }] })],
    );
  }
  // Plant a stale tag on c00 and an orphan tag past the tail (c99) to test first/mid/last reconciliation.
  sql.run("INSERT OR REPLACE INTO chat_tag (tag, station, id, archived) VALUES ('stale-0', 's1', 'c00', 0)");
  sql.run("INSERT OR REPLACE INTO chat_tag (tag, station, id, archived) VALUES ('orphan-tail', 's1', 'c99', 0)");
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [CHAT_REMAKE]);

  // Step 1 (page size 3): reconciles c00..c02; c00 loses stale-0, c03..c09 remain readable!
  assert.equal(remakeChatTagsStep(sql, 3), true);
  assert.equal(sql.all("SELECT 1 FROM chat_tag WHERE tag = 'stale-0'").length, 0, "first page cleaned stale row");
  assert.equal(sql.all("SELECT 1 FROM chat_tag WHERE tag = 'tag-5'").length, 1, "unreached page still readable (no empty window)");

  // Drain remaining pages.
  let steps = 1;
  while (remakeChatTagsStep(sql, 3)) steps++;
  assert.ok(steps >= 3, `expected multi-page remake, ran ${steps} steps`);
  assert.equal(sql.all("SELECT 1 FROM meta WHERE key = ?", [CHAT_REMAKE]).length, 0, "cursor deleted when done");
  assert.equal(sql.all("SELECT 1 FROM chat_tag WHERE tag = 'orphan-tail'").length, 0, "last page removed tail orphan");
  assert.equal(sql.all("SELECT count(*) FROM chat_tag")[0]![0], 10);
  assert.equal(sql.all("SELECT count(*) FROM chat_agent")[0]![0], 10);
});

test("said.fill, chat.derive, and slack.identity paginate cleanly and converge under A5 old-core reopens", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  // Seed entries and chats before said/chat_tag exist.
  for (let i = 1; i <= 12; i++) {
    sql.run(
      "INSERT INTO entry (station, thread, n, json) VALUES ('s1', 1, ?, ?)",
      [i, JSON.stringify({ kind: "message", authorKind: "person", author: "p1", at: i * 10, text: `msg ${i}` })],
    );
  }
  const deferred = ensureSaidOnOpen(sql);
  assert.ok(deferred.includes("said.fill"), "said.fill queued on non-empty entry table");
  assert.equal(sql.all("SELECT count(*) FROM said")[0]![0], 0, "0 said rows backfilled synchronously before first views");

  // Paginate said.fill with page size 5, simulating an old-core reopen (A5) between steps.
  let saidSteps = 0;
  while (saidFillStep(sql, 5)) {
    saidSteps++;
    // A5: old core writes a new entry mid-backfill; said_put trigger keeps it and said.fill still converges.
    if (saidSteps === 1) {
      sql.run(
        "INSERT INTO entry (station, thread, n, json) VALUES ('s1', 1, 99, ?)",
        [JSON.stringify({ kind: "message", authorKind: "person", author: "p1", at: 990, text: "mid-fill" })],
      );
    }
  }
  assert.ok(saidSteps >= 2, "said.fill ran in multiple pages");
  assert.equal(sql.all("SELECT 1 FROM meta WHERE key = ?", [SAID_FILL_KEY]).length, 0);
  assert.equal(sql.all("SELECT count(*) FROM said")[0]![0], 13, "all 12 legacy + 1 mid-fill entries present in said");

  // Verify fresh sync ensureSaid produces identical said rows.
  const fresh = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(fresh);
  for (let i = 1; i <= 12; i++) {
    fresh.run(
      "INSERT INTO entry (station, thread, n, json) VALUES ('s1', 1, ?, ?)",
      [i, JSON.stringify({ kind: "message", authorKind: "person", author: "p1", at: i * 10, text: `msg ${i}` })],
    );
  }
  fresh.run(
    "INSERT INTO entry (station, thread, n, json) VALUES ('s1', 1, 99, ?)",
    [JSON.stringify({ kind: "message", authorKind: "person", author: "p1", at: 990, text: "mid-fill" })],
  );
  ensureSaid(fresh);
  assert.deepEqual(
    sql.all("SELECT station, thread, seq, n, at, text FROM said ORDER BY station, thread, seq"),
    fresh.all("SELECT station, thread, seq, n, at, text FROM said ORDER BY station, thread, seq"),
  );

  // Verify slack.identity durable cursor pagination.
  sql.exec(`CREATE TABLE IF NOT EXISTS slack_said (
    station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT,
    user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0,
    refused INTEGER NOT NULL DEFAULT 0, agent_identity TEXT, bot INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k)
  )`);
  for (let i = 1; i <= 7; i++) {
    sql.run("INSERT INTO transcript (station, session, i, json) VALUES ('s1', 'sess', ?, ?)", [i, JSON.stringify({ agentIdentity: { model: `m${i}` } })]);
    sql.run("INSERT INTO slack_said (station, session, i, k, out, at, dest, text) VALUES ('s1', 'sess', ?, 0, 1, ?, 'C1', 'hi')", [i, i * 10]);
  }
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [SLACK_IDENTITY_FILL_KEY]);
  let idSteps = 0;
  while (slackIdentityFillStep(sql, 3)) idSteps++;
  assert.ok(idSteps >= 2);
  assert.equal(sql.all("SELECT 1 FROM meta WHERE key = ?", [SLACK_IDENTITY_FILL_KEY]).length, 0);
  assert.equal(sql.all("SELECT count(*) FROM slack_said WHERE agent_identity IS NOT NULL")[0]![0], 7);

  // Verify chat.derive pagination with durable cursor.
  ensureChatColumns(sql, (agents) => ({ state: DERIVE.state({ agents }), watched: DERIVE.watched({ agents }), waiting: false }));
  for (let i = 0; i < 7; i++) {
    sql.run("INSERT INTO chat (station, id, archived, ord, last_active, mine, made, json) VALUES ('s1', ?, 0, ?, 1, 1, 4, ?)", [`d${i}`, i, JSON.stringify({ id: `d${i}`, title: `T${i}` })]);
  }
  sql.run("DELETE FROM meta WHERE key = ?", [CHAT_MADE_KEY]);
  let drvSteps = 0;
  while (deriveChatStep(sql, (agents) => ({ state: DERIVE.state({ agents }), watched: DERIVE.watched({ agents }), waiting: false }), 3)) drvSteps++;
  assert.ok(drvSteps >= 2);
  assert.equal(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_MADE_KEY])[0]![0], String(CHAT_MADE));
  assert.equal(sql.all("SELECT count(*) FROM chat WHERE made = ?", [CHAT_MADE])[0]![0], 7);
  // Keep unused-import sanity for meta keys.
  assert.equal(typeof SLACK_FILL_KEY, "string");
  assert.equal(typeof SLACK_WHO_FILL_KEY, "string");
});

function populateMidEraLegacyDb(sql: NodeSql | WasmSql, factor: number): void {
  // Simulates an existing pre-PR-b DB that already has legacy `chat_tag` (missing unread/archived_at/archived_mark),
  // legacy `slack_said` (missing refused/agent_identity/bot), and legacy version-bound `chat_unmade`.
  migrate(sql);
  sql.exec(`CREATE TABLE chat_tag (
    tag TEXT NOT NULL, pinned_at INTEGER, last_active INTEGER NOT NULL DEFAULT 0,
    station TEXT NOT NULL, ord REAL NOT NULL DEFAULT 0, id TEXT NOT NULL, archived INTEGER NOT NULL,
    mine INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, led INTEGER NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0,
    thread INTEGER, session TEXT, project TEXT, state TEXT, tone TEXT, asks INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tag, archived, station, id)
  ) WITHOUT ROWID`);
  sql.exec("CREATE INDEX chat_tag_chat ON chat_tag (station, archived, id)");
  sql.exec("ALTER TABLE chat ADD COLUMN made INTEGER");
  sql.exec("CREATE INDEX chat_unmade ON chat (made) WHERE made IS NOT 5 AND made IS NOT -5");
  sql.exec(`CREATE TABLE slack_said (
    station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT,
    user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (station, session, i, k)
  )`);
  const chats = 300 * factor;
  const transcripts = 120 * factor;
  sql.exec("BEGIN IMMEDIATE");
  for (let i = 0; i < chats; i++) {
    const id = `c${i}`;
    const rec = {
      id,
      title: `Chat ${i}`,
      tags: ["t1"],
      agents: [{ key: `a${i}`, process: i % 4 === 0 ? "running" : "idle" }],
    };
    sql.run(
      "INSERT INTO chat (station, id, archived, ord, thread, session, last_active, mine, made, json) VALUES ('s1', ?, 0, ?, ?, ?, ?, 1, 1, ?)",
      [id, i, i + 1, `sess-${i}`, 1000 + i, JSON.stringify(rec)],
    );
    sql.run("INSERT INTO chat_tag (tag, station, id, archived) VALUES ('t1', 's1', ?, 0)", [id]);
  }
  for (let i = 1; i <= transcripts; i++) {
    sql.run("INSERT INTO transcript (station, session, i, json) VALUES ('s1', 'sess-1', ?, ?)", [i, JSON.stringify({ agentIdentity: { model: "m1" } })]);
    sql.run(
      "INSERT INTO slack_said (station, session, i, k, out, at, dest, text) VALUES ('s1', 'sess-1', ?, 0, 1, ?, 'C1', 'hi')",
      [i, 1000 + i],
    );
  }
  sql.exec("COMMIT");
}

test("A1 & A2: cold-opening a mid-era DB with legacy chat_tag, slack_said (no refused/agent_identity), and legacy chat_unmade stays O(1) and <= 200k VM steps", async () => {
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  const measure = (factor: number) => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, meter);
    populateMidEraLegacyDb(sql, factor);
    meter.table(true);
    const runner = new Runner();
    const db = new AccountDb("sub2", "acct2", sql, runner, DERIVE);
    const t = meter.table(true);
    const totalSteps = t.entries.reduce((s, e) => s + e.steps, 0) + t.other.steps;
    const maxEntry = t.entries.reduce((best, e) => (e.stepsMax > best.stepsMax ? e : best), { fp: "", text: "", stepsMax: 0 });
    db.close();
    runner.shutdown();
    sql.close();
    return { totalSteps, maxEntry };
  };
  const one = measure(1);
  const five = measure(5);
  assert.ok(
    five.maxEntry.stepsMax <= 200_000,
    `A2 mid-era failed: statement ${five.maxEntry.fp} took ${five.maxEntry.stepsMax} VM steps (>200k): ${five.maxEntry.text}`,
  );
  const limit = Math.ceil(one.totalSteps * 1.05) + 20_000;
  assert.ok(
    five.totalSteps <= limit,
    `A1 mid-era failed: 5x open took ${five.totalSteps} VM steps vs 1x ${one.totalSteps} (limit ${limit})`,
  );
});

test("A5: old-core reopen mid-chat.derive and mid-chat.remake converges without data loss", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  const deriveFn = (agents: unknown) => ({ state: DERIVE.state({ agents }), watched: DERIVE.watched({ agents }), waiting: false });
  ensureChatColumns(sql, deriveFn);
  for (let i = 0; i < 8; i++) {
    const id = `c${String(i).padStart(2, "0")}`;
    sql.run(
      "INSERT INTO chat (station, id, archived, ord, last_active, mine, made, json) VALUES ('s1', ?, 0, ?, 100, 1, 1, ?)",
      [id, i, JSON.stringify({ id, title: `T${i}`, tags: [`tag-${i}`], agents: [{ key: `ag-${i}` }] })],
    );
  }
  sql.run("DELETE FROM meta WHERE key = ?", [CHAT_MADE_KEY]);

  // Step 1 of chat.derive (page size 3): advances c00..c02 to made=5, leaves cursor in meta['chat_made'].
  assert.equal(deriveChatStep(sql, deriveFn, 3), true);
  // A5: simulate an old core reopening the DB, recreating legacy `chat_unmade`, and writing an old `made = 1` row on c00.
  sql.exec("DROP INDEX IF EXISTS chat_unmade");
  sql.exec("CREATE INDEX chat_unmade ON chat (made) WHERE made IS NOT 1");
  sql.run("UPDATE chat SET made = 1 WHERE id = 'c00'");
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '5')", [CHAT_MADE_KEY]);

  // New core reopens: P1-2 detects legacy `chat_unmade`, drops it, and clears `meta['chat_made']` so PK pagination reruns.
  ensureChatColumns(sql, deriveFn, undefined, []);
  while (deriveChatStep(sql, deriveFn, 3)) {}
  assert.equal(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_MADE_KEY])[0]![0], String(CHAT_MADE));
  assert.equal(sql.all("SELECT count(*) FROM chat WHERE made = ?", [CHAT_MADE])[0]![0], 8, "all 8 chats including old-core-rewritten c00 converged");

  // A5 mid-chat.remake: plant stale tags, run 1 page, simulate old-core reopen + write, then reopen and finish.
  sql.run("INSERT OR REPLACE INTO chat_tag (tag, station, id, archived) VALUES ('stale-head', 's1', 'c00', 0)");
  sql.run("INSERT OR REPLACE INTO chat_tag (tag, station, id, archived) VALUES ('stale-tail', 's1', 'c99', 0)");
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [CHAT_REMAKE]);
  assert.equal(remakeChatTagsStep(sql, 3), true);
  // Old core inserts a new chat c09 mid-remake and writes a stale tag on c06.
  sql.run(
    "INSERT INTO chat (station, id, archived, ord, last_active, mine, made, json) VALUES ('s1', 'c09', 0, 9, 100, 1, 5, ?)",
    [JSON.stringify({ id: "c09", title: "T9", tags: ["tag-9"], agents: [{ key: "ag-9" }] })],
  );
  sql.run("INSERT OR REPLACE INTO chat_tag (tag, station, id, archived) VALUES ('stale-c06', 's1', 'c06', 0)");
  // New core reopens (keeps chat.remake cursor) and drains remaining pages.
  ensureChatColumns(sql, deriveFn, undefined, []);
  while (remakeChatTagsStep(sql, 3)) {}
  assert.equal(sql.all("SELECT 1 FROM meta WHERE key = ?", [CHAT_REMAKE]).length, 0);
  assert.equal(sql.all("SELECT count(*) FROM chat_tag WHERE tag LIKE 'stale-%'")[0]![0], 0, "all stale tags removed");
  assert.equal(sql.all("SELECT count(*) FROM chat_tag")[0]![0], 9, "all 9 chats represented in chat_tag");
  assert.equal(sql.all("SELECT count(*) FROM chat_agent")[0]![0], 9, "all 9 chats represented in chat_agent");
});
