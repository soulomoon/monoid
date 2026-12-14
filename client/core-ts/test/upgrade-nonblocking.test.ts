import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Data, dbName } from "../src/data.ts";
import { CHAT_COUNTS_REMAKE, countsBeforeDerive } from "../src/db/chat-counts.ts";
import { ENTRY_THING_PRED } from "../src/db/entry-things.ts";
import { CHAT_READS } from "../src/db/chat-reads.ts";
import { CHAT_REMAKE, SLACK_SAID_BOT_BACKFILL_DONE, SLACK_SAID_BOT_BACKFILL_KEY } from "../src/db/schema.ts";
import { Bridge, BridgeHost, type Native } from "../src/hosts/bridge.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import type { SqlValue } from "../src/host.ts";
import { Runner } from "../src/runtime.ts";
import { makeClientHubPqKey, toBase64, fromBase64 } from "../src/station/hub-wire.ts";
import { FakeHost } from "../src/testing.ts";
import { utf8 } from "../src/util.ts";
import { run } from "./run.ts";

const ST = "ws/st-upgrade";

function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}

function fromHex(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, "hex"));
}

function mockNative(callSync: (op: string, json: string) => string): Native {
  return {
    call: () => {},
    callSync,
    emit: () => {},
    emitBytes: () => {},
    now: () => 0,
    monotonic: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  } as unknown as Native;
}

async function openData(sql: NodeSql) {
  const host = new FakeHost();
  host.openDbHook = (name) => (name === dbName("u1") ? sql : null);
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "u1" });
  await run(data.open(["u1"]));
  return { data, runner, host };
}

test("an optional entry_thing install rolls back on FULL, reads through entry and retries on reopen", async () => {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  const seed = await openData(sql);
  seed.data.putItems("entry", ST, "7", [[1, { kind: "edit" }]]);
  await run(seed.data.written);
  seed.runner.shutdown();
  sql.exec("DROP TRIGGER entry_thing_put; DROP TABLE entry_thing");
  const exec = sql.exec.bind(sql);
  let failed = false;
  sql.exec = q => {
    if (q.startsWith("CREATE TRIGGER entry_thing_put")) { failed = true; throw Error("SQLITE_FULL"); }
    exec(q);
  };
  const unavailable = await openData(sql);
  assert.ok(failed);
  assert.equal(unavailable.data.logThings(ST, "7", 1).size, 1);
  await run(unavailable.data.logNumbersEnsured);
  assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name='entry_thing'"), []);
  unavailable.runner.shutdown();
  sql.exec = exec;
  const resumed = await openData(sql);
  await run(resumed.data.logNumbersEnsured);
  assert.deepEqual(sql.all("SELECT n FROM entry_thing WHERE station=? AND thread=7", [ST]), [[1]]);
  resumed.runner.shutdown();
  // An older writer recreated the partial index on this ready database.
  sql.exec(`CREATE INDEX entry_things ON entry(station,thread,n) WHERE ${ENTRY_THING_PRED}`);
  const reopened = await openData(sql);
  assert.equal(sql.all("SELECT name FROM sqlite_master WHERE name='entry_things'").length, 1);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key='entry_thing_fill'"), []);
  await run(reopened.data.logNumbersEnsured);
  assert.equal(sql.all("SELECT name FROM sqlite_master WHERE name='entry_things'").length, 0);
  reopened.runner.shutdown();
  raw.close();
});

test("entry_thing backfill is deferred on nonempty databases and optional on a future read-only schema", async () => {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  const first = await openData(sql);
  first.data.putItems("entry", ST, "7", [[1, { thread: 7, n: 1, kind: "message", text: "https://example.com" }]]);
  await run(first.data.written);
  await run(first.data.logNumbersEnsured);
  first.runner.shutdown();
  sql.exec("DROP TABLE entry_thing");
  const queries: string[] = [];
  const all = sql.all.bind(sql);
  sql.all = (q, params) => {
    queries.push(q);
    return all(q, params);
  };
  const changes = () => JSON.stringify(all("SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version)"));
  const old = await openData(sql);
  assert.equal(all("SELECT n FROM entry_thing").length, 0, "no entries copied on open");
  assert.equal(old.data.logThings(ST, "7", 1).size, 1);
  assert.doesNotMatch(queries.find(q => q.includes("json_array_length"))!, /INDEXED BY entry_things/);
  await run(old.data.logNumbersEnsured);
  assert.deepEqual(all("SELECT n FROM entry_thing"), [[1]]);
  queries.length = 0;
  old.data.logThings(ST, "7", 2);
  assert.match(queries.find(q => q.includes("json_array_length"))!, /FROM entry_thing AS t/);
  old.runner.shutdown();
  sql.exec("DROP TRIGGER entry_thing_put; PRAGMA user_version = 99");
  const newer = changes();
  queries.length = 0;
  const ro = await openData(sql);
  assert.equal(ro.data.logThings(ST, "7", 1).size, 1);
  assert.doesNotMatch(queries.find(q => q.includes("json_array_length"))!, /INDEXED BY entry_things/);
  assert.equal(changes(), newer);
  ro.runner.shutdown();
  sql.exec(`CREATE INDEX entry_things ON entry (station, thread, n) WHERE ${ENTRY_THING_PRED}`);
  const indexed = changes();
  queries.length = 0;
  const oldIndex = await openData(sql);
  assert.equal(oldIndex.data.logThings(ST, "7", 1).size, 1);
  assert.match(queries.find(q => q.startsWith("SELECT n, json FROM entry"))!, /INDEXED BY entry_things/);
  assert.equal(changes(), indexed);
  oldIndex.runner.shutdown();
  raw.close();
});

test("a newer schema reads Things through entry when its metadata cannot confirm the backfill", async () => {
  for (const [meta, indexed] of [
    ["DROP TABLE meta", false],
    ["ALTER TABLE meta RENAME COLUMN key TO newer_key", true],
    ["INSERT INTO meta (key, value) VALUES ('entry_thing_fill', '1')", true],
  ] as const) {
    const raw = new DatabaseSync(":memory:");
    const sql = new NodeSql(raw, true);
    const seed = await openData(sql);
    seed.data.putItems("entry", ST, "7", [[1, { kind: "message", text: "https://example.com" }]]);
    await run(seed.data.written);
    seed.runner.shutdown();
    sql.exec("DELETE FROM entry_thing");
    if (indexed) sql.exec(`CREATE INDEX entry_things ON entry(station, thread, n) WHERE ${ENTRY_THING_PRED}`);
    sql.exec(meta);
    sql.exec("PRAGMA user_version = 99; PRAGMA query_only = ON");
    const all = sql.all.bind(sql);
    const changes = () => all("SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version)");
    const before = changes();
    const queries: string[] = [];
    sql.all = (q, params) => { queries.push(q); return all(q, params); };
    const ro = await openData(sql);
    try {
      assert.equal(ro.data.logThings(ST, "7", 1).size, 1, meta);
      const read = queries.find(q => q.startsWith("SELECT n, json FROM entry"));
      assert.ok(read, meta);
      assert.equal(read.includes("INDEXED BY entry_things"), indexed);
      if (meta === "DROP TABLE meta") assert.ok(queries.every(q => !q.includes("FROM meta")));
      assert.deepEqual(changes(), before);
    } finally {
      ro.runner.shutdown();
      raw.close();
    }
  }
});

test("pre-#11144/#11187 non-empty DB upgrade defers large indexes and slack_said bot backfill off cold open, resumes across restart, and writes 0 on reopen", async () => {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);

  // 1. Seed a realistic non-empty DB then downgrade schema to pre-#11144 / pre-#11187 state.
  const first = await openData(sql);
  first.data.putItems(
    "entry",
    ST,
    "7",
    Array.from({ length: 40 }, (_, i) => [
      i + 1,
      {
        thread: 7,
        n: i + 1,
        kind: "message",
        ts: `${i + 1}.0`,
        authorKind: i % 2 === 0 ? "person" : "agent",
        author: i % 2 === 0 ? "alice@example.com" : "k1",
        text: `entry message ${i + 1}`,
        at: 1000 + i,
      },
    ]),
  );
  const bigBlob = "x".repeat(32_768);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="U_HUMAN" ts="100.0">hi human</message>' }],
    [1, { kind: "tool_result", output: bigBlob }],
    [2, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B_BOT" bot ts="101.0">bot alert</message>' }],
  ]);
  first.data.putItems("transcript", ST, "s2", [
    [0, { kind: "tool_result", output: bigBlob }],
    [1, { kind: "user", text: '<message via="group" thread="G1/2.0" from="U_GRP" ts="200.0">hello group</message>' }],
    [2, { kind: "user", text: '<message via="comma" thread="M1/3.0" from="U_COM" ts="201.0">hello comma</message>' }],
  ]);
  first.data.putItems("transcript", ST, "s3", [
    [0, { kind: "assistant", text: "plain assistant turn with no tags" }],
    [1, { kind: "user", text: '<message via="slack" thread="C2/4.0" from="B_BOT2" bot ts="300.0">second bot</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Inject one malformed JSON row into transcript (must never break SQL json_valid guard).
  sql.run("INSERT INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [ST, "s2", 99, "{not-valid-json"]);

  // Downgrade to pre-#11144 / pre-#11187: legacy 3-col entry_person, missing said_station_at/said_at/slack_said_at,
  // and slack_said without `bot` column (and without group/comma rows that were not parsed pre-#11187).
  sql.exec(`
    DROP INDEX IF EXISTS entry_person;
    CREATE INDEX entry_person ON entry (station, thread, n)
      WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person';
    DROP INDEX IF EXISTS said_station_at;
    DROP INDEX IF EXISTS said_at;
    DROP INDEX IF EXISTS slack_said_at;
    CREATE TABLE slack_said_old (
      station TEXT NOT NULL,
      session TEXT NOT NULL,
      i INTEGER NOT NULL,
      k INTEGER NOT NULL,
      out INTEGER NOT NULL,
      call TEXT,
      user TEXT,
      who TEXT,
      at INTEGER NOT NULL,
      dest TEXT NOT NULL,
      text TEXT NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      agent_identity TEXT,
      PRIMARY KEY (station, session, i, k)
    );
    INSERT INTO slack_said_old
      SELECT station, session, i, k, out, call, user, who, at, dest, text, failed, refused, agent_identity
      FROM slack_said
      WHERE dest LIKE 'C%';
    DROP TABLE slack_said;
    ALTER TABLE slack_said_old RENAME TO slack_said;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  // 2. Cold open on downgraded non-empty DB must NOT scan transcript rows or build any large-table index.
  const openExecs: string[] = [];
  const openReads: string[] = [];
  const origExec = sql.exec.bind(sql);
  const origAll = sql.all.bind(sql);
  sql.exec = (q: string) => {
    openExecs.push(q);
    origExec(q);
  };
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    openReads.push(q);
    return origAll(q, params);
  };

  const reopened = await openData(sql);
  sql.exec = origExec;
  sql.all = origAll;

  // No large-table index built synchronously on cold open.
  assert.equal(
    openExecs.some((q) => /CREATE INDEX.*(entry_person|said_station_at|said_at|slack_said_at)/.test(q)),
    false,
    `cold open must defer large-table indexes, saw: ${openExecs.join(" | ")}`,
  );
  // No transcript rows read into JS on cold open.
  assert.equal(
    openReads.some((q) => /\bFROM\s+transcript\b/i.test(q)),
    false,
    `cold open must not read transcript rows, saw: ${openReads.join(" | ")}`,
  );
  // `bot` column added and durable backfill marker recorded atomically.
  const cols = sql.all("PRAGMA table_info(slack_said)").map((r) => String(r[1]));
  assert.ok(cols.includes("bot"), "bot column added on upgrade");
  const marker = sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]);
  assert.deepEqual(marker, [], "done sentinel absent until background backfill finishes");
  // Queries still work before background steps finish.
  assert.equal(reopened.data.peopleOutline(ST, 7, 40).length, 20);
  assert.ok(reopened.data.slackSaid(ST, "s1").length >= 1);

  // Track transcript scans during background completion: 32 KB tool_result blobs must be filtered in SQL.
  let maxRowLen = 0;
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const rows = origAll(q, params);
    if (q.includes("FROM transcript WHERE station = ? AND session = ?")) {
      for (const r of rows) maxRowLen = Math.max(maxRowLen, String(r[1] ?? "").length);
    }
    return rows;
  };
  await run(reopened.data.logNumbersEnsured);
  sql.all = origAll;
  reopened.runner.shutdown();

  assert.ok(maxRowLen > 0 && maxRowLen < 1024, `32 KB tool_result blobs must be filtered out in SQL, max row was ${maxRowLen}`);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  const entryPersonDdl = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0]?.[0] ?? "");
  assert.ok(entryPersonDdl.includes("$.at") && entryPersonDdl.includes("$.fromBot"), `upgraded entry_person: ${entryPersonDdl}`);
  const idxs = sql
    .all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('said_station_at', 'slack_said_at') ORDER BY name")
    .map((r) => String(r[0]));
  assert.deepEqual(idxs, ["said_station_at", "slack_said_at"]);

  const rows = sql.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i");
  assert.deepEqual(rows, [
    ["s1", 0, "C1/1.0", "U_HUMAN", 0],
    ["s1", 2, "C1/1.0", "B_BOT", 1],
    ["s2", 1, "G1/2.0", "U_GRP", 0],
    ["s2", 2, "M1/3.0", "U_COM", 0],
    ["s3", 1, "C2/4.0", "B_BOT2", 1],
  ]);

  // 3. Simulate restart mid-backfill (cursor persisted after s1): only s2 & s3 are scanned, s1 is skipped.
  sql.exec(`
    DELETE FROM slack_said WHERE session IN ('s2', 's3');
    INSERT OR REPLACE INTO meta (key, value) VALUES ('${SLACK_SAID_BOT_BACKFILL_KEY}', '${JSON.stringify([ST, "s1"])}');
  `);
  const scannedSessions: string[] = [];
  sql.all = (q: string, params?: readonly SqlValue[]) => {
    const out = origAll(q, params);
    if (q.includes("FROM transcript WHERE station = ? AND session = ?")) {
      scannedSessions.push(String(params?.[1]));
    }
    return out;
  };
  const resumed = await openData(sql);
  await run(resumed.data.logNumbersEnsured);
  sql.all = origAll;
  resumed.runner.shutdown();

  assert.deepEqual(scannedSessions, ["s2", "s3"], "resumes from persisted cursor without rescanning s1");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  assert.deepEqual(sql.all("SELECT session, i, dest, user, bot FROM slack_said ORDER BY session, i"), rows);

  // 4. Subsequent steady-state cold open performs 0 DDL writes.
  const writesOnSteadyOpen: string[] = [];
  sql.exec = (q: string) => {
    if (!/^\s*PRAGMA\b/i.test(q)) writesOnSteadyOpen.push(q);
    origExec(q);
  };
  const steady = await openData(sql);
  await run(steady.data.logNumbersEnsured);
  sql.exec = origExec;
  steady.runner.shutdown();
  assert.deepEqual(writesOnSteadyOpen, [], "steady-state reopen performs 0 DDL writes");
});

test("a chat index and trigger of an older schema are made again after the first views, never on cold open; a remake cut short is done at the next open", async () => {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  const first = await openData(sql);
  await run(first.data.written);
  first.runner.shutdown();
  const put = raw.prepare("INSERT INTO chat (station, id, archived, ord, last_active, mine, json) VALUES (?, ?, 0, ?, ?, 1, ?)");
  for (let i = 0; i < 30; i++) put.run(ST, `c${i}`, i, 1000 + i, JSON.stringify({ id: `c${i}`, title: `c${i}`, project: i % 2 === 0 ? "P" : "Q", tags: i % 3 === 0 ? ["red"] : [], agents: [] }));
  // (their columns derived, as this core's writer puts them)
  const derived = await openData(sql);
  await run(derived.data.logNumbersEnsured);
  derived.runner.shutdown();
  const tagsNow = () => sql.all("SELECT tag, count(*) FROM chat_tag WHERE station = ? AND archived = 0 GROUP BY tag", [ST]);
  assert.deepEqual(tagsNow(), [["red", 10]]);

  // The schema of a core from before: `chat_group` without `waiting` (#11326), a trigger not this core's, and
  // `chat_tag` behind what `chat` says.
  sql.exec(`
    DROP INDEX chat_visible;
    DROP INDEX chat_group;
    CREATE INDEX chat_group ON chat (station, archived, project, last_active DESC, mine, hidden, watched, state, running, tone, asks, unread, thread, session, led) WHERE archived = 0 AND coalesce(led, 0) = 0;
    DROP TRIGGER chat_tag_drop;
    CREATE TRIGGER chat_tag_drop AFTER DELETE ON chat BEGIN DELETE FROM chat_tag WHERE station = old.station AND id = old.id; END;
    DELETE FROM chat_tag;
  `);

  // Cold open: no index of `chat` made, `chat_tag` and `chat_agent` not made again; the remake marked in `meta`.
  const openExecs: string[] = [];
  const origExec = sql.exec.bind(sql);
  sql.exec = (q: string) => {
    openExecs.push(q);
    origExec(q);
  };
  const reopened = await openData(sql);
  sql.exec = origExec;
  assert.equal(openExecs.some((q) => /CREATE INDEX/.test(q)), false, `no index made on cold open: ${openExecs.join(" | ")}`);
  assert.equal(openExecs.some((q) => /^\s*INSERT OR (IGNORE|REPLACE) INTO chat_(agent|tag)/.test(q)), false, "chat_agent and chat_tag not made again on cold open");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [["1"]], "the remake marked with the trigger made again");
  assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name = 'chat_group'"), [["chat_group"]], "the old chat_group stays on disk until atomic swap");
  assert.doesNotMatch(String(sql.all("SELECT sql FROM sqlite_master WHERE name = 'chat_group'")[0]?.[0]), /\bwaiting\b/, "old chat_group not upgraded yet on cold open");
  // Read meanwhile: `chat_group` named by INDEXED BY read without it, the same answer.
  const projects = () => reopened.data.chatCounted(CHAT_READS.projectSummary, { station: ST }).map((r) => [r[0], r[1]]);
  assert.deepEqual(projects(), [["P", 15], ["Q", 15]]);
  assert.deepEqual(tagsNow(), [], "chat_tag as it was until made again");

  const p = { stations: [ST], mine: false, hidden: 0 as const, watching: false, threads: [], sessions: [], limit: 3 };
  const window = () => reopened.data.chatWindow(CHAT_READS.window, p, { ...p, unread: false, projectMode: 0 }).map((r) => r.id);
  const db = reopened.data.of(ST)!;
  assert.equal(db.chatIndexReady("chat_visible"), false);
  assert.deepEqual(window(), ["c29", "c28", "c27"]);
  await run(reopened.data.logNumbersEnsured);
  assert.equal(db.chatIndexReady("chat_visible"), true);
  assert.deepEqual(window(), ["c29", "c28", "c27"]);
  reopened.runner.shutdown();
  assert.match(String(sql.all("SELECT sql FROM sqlite_master WHERE name = 'chat_group'")[0]?.[0]), /\bwaiting\b/, "chat_group made after the first views");
  assert.deepEqual(tagsNow(), [["red", 10]], "chat_tag made again after the first views");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [], "the mark deleted with it");
  assert.deepEqual(projects(), [["P", 15], ["Q", 15]]);

  // An app stopped after the triggers were made again and before `chat_tag` was: its next open makes it, after the
  // first views, of the mark alone.
  sql.exec(`DELETE FROM chat_tag; INSERT INTO meta (key, value) VALUES ('${CHAT_REMAKE}', '1');`);
  const execs: string[] = [];
  sql.exec = (q: string) => {
    execs.push(q);
    origExec(q);
  };
  const resumed = await openData(sql);
  assert.equal(execs.some((q) => /^\s*INSERT OR (IGNORE|REPLACE) INTO chat_(agent|tag)/.test(q)), false, "not on cold open");
  await run(resumed.data.logNumbersEnsured);
  sql.exec = origExec;
  resumed.runner.shutdown();
  assert.deepEqual(tagsNow(), [["red", 10]]);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), []);

  // Then steady: an open writes no DDL.
  const steadyExecs: string[] = [];
  sql.exec = (q: string) => {
    if (!/^\s*PRAGMA\b/i.test(q)) steadyExecs.push(q);
    origExec(q);
  };
  const steady = await openData(sql);
  await run(steady.data.logNumbersEnsured);
  sql.exec = origExec;
  steady.runner.shutdown();
  assert.deepEqual(steadyExecs, []);
});

test("pre-agent_identity + pre-bot upgrade backfills agent_identity without transcript scan and schedules bot backfill", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await openData(sql);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B1" bot ts="10.0">bot</message>' }],
    [1, { kind: "user", text: '<message via="group" thread="G1/1.0" from="U2" ts="11.0">grp</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Recreate slack_said without agent_identity and without bot.
  sql.exec(`
    CREATE TABLE slack_said_legacy (
      station TEXT NOT NULL,
      session TEXT NOT NULL,
      i INTEGER NOT NULL,
      k INTEGER NOT NULL,
      out INTEGER NOT NULL,
      call TEXT,
      user TEXT,
      who TEXT,
      at INTEGER NOT NULL,
      dest TEXT NOT NULL,
      text TEXT NOT NULL,
      failed INTEGER NOT NULL DEFAULT 0,
      refused INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (station, session, i, k)
    );
    INSERT INTO slack_said_legacy
      SELECT station, session, i, k, out, call, user, who, at, dest, text, failed, refused
      FROM slack_said
      WHERE dest LIKE 'C%';
    DROP TABLE slack_said;
    ALTER TABLE slack_said_legacy RENAME TO slack_said;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  const reopened = await openData(sql);
  const cols = sql.all("PRAGMA table_info(slack_said)").map((r) => String(r[1]));
  assert.ok(cols.includes("agent_identity") && cols.includes("bot"));
  await run(reopened.data.logNumbersEnsured);
  reopened.runner.shutdown();

  const rows = sql.all("SELECT i, dest, user, bot FROM slack_said ORDER BY i");
  assert.deepEqual(rows, [
    [0, "C1/1.0", "B1", 1],
    [1, "G1/1.0", "U2", 0],
  ]);
});

test("BridgeHost and makeClientHubPqKey delegate ML-DSA-87 keygen/sign to native shell ops and fall back cleanly", () => {
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = (i * 7 + 3) & 0xff;
  const reference = ml_dsa87.keygen(seed);
  const msg = "monoid-hub:v1:nonce123:client456:0:ws1";

  // 1. BridgeHost native path invokes crypto.mldsa87Keygen and crypto.mldsa87Sign with hex encoding matching shell/src/crypto.rs.
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const bridge = new Bridge(
    mockNative((op, json) => {
      const params = JSON.parse(json) as Record<string, unknown>;
      calls.push({ op, params });
      if (op === "crypto.mldsa87Keygen") {
        assert.deepEqual(fromHex(String(params.seed)), seed);
        return JSON.stringify({ value: { seed: toHex(seed), publicKey: toHex(reference.publicKey) } });
      }
      if (op === "crypto.mldsa87Sign") {
        assert.deepEqual(fromHex(String(params.seed)), seed);
        const m = fromHex(String(params.message));
        return JSON.stringify({ value: { signature: toHex(ml_dsa87.sign(m, reference.secretKey)) } });
      }
      return JSON.stringify({ error: `unexpected op ${op}` });
    }),
  );
  const host = new BridgeHost(bridge, "https://still.fail", true);

  const pqNative = makeClientHubPqKey(seed, host);
  const sigB64 = pqNative.sign(msg);
  assert.deepEqual(calls.map((c) => c.op), ["crypto.mldsa87Keygen", "crypto.mldsa87Sign"]);
  assert.equal(pqNative.publicKey, toBase64(reference.publicKey, true));
  assert.equal(ml_dsa87.verify(fromBase64(sigB64), utf8(msg), reference.publicKey), true);

  // 2. Fallback path when shell does not implement crypto.mldsa87*.
  const unsupported = new BridgeHost(
    new Bridge(mockNative(() => JSON.stringify({ error: "unknown op" }))),
    "https://still.fail",
    true,
  );
  const pqFallback = makeClientHubPqKey(seed, unsupported);
  assert.equal(pqFallback.publicKey, pqNative.publicKey);
  assert.equal(pqFallback.pkSha256, pqNative.pkSha256);
  const sigFallback = pqFallback.sign(msg);
  assert.equal(ml_dsa87.verify(fromBase64(sigFallback), utf8(msg), reference.publicKey), true);
});

test("already-migrated DB with bot column but missing done sentinel (killed mid-#11187 fill) heals in background and notifies slack log/query subscribers", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await openData(sql);
  first.data.putItems("transcript", ST, "s1", [
    [0, { kind: "user", text: '<message via="slack" thread="C1/1.0" from="B_BOT" bot ts="100.0">bot</message>' }],
    [1, { kind: "user", text: '<message via="group" thread="G1/2.0" from="U_GRP" ts="101.0">grp</message>' }],
  ]);
  await run(first.data.written);
  first.runner.shutdown();

  // Simulate #11187 having autocommitted `ALTER TABLE slack_said ADD COLUMN bot` and getting killed during `#fillSlackSaid()`:
  // `bot` column ALREADY exists, old rows still have bot=0, group row is missing, and meta done sentinel is absent.
  sql.exec(`
    DELETE FROM slack_said WHERE dest NOT LIKE 'C%';
    UPDATE slack_said SET bot = 0;
    DELETE FROM meta WHERE key = '${SLACK_SAID_BOT_BACKFILL_KEY}';
  `);

  const reopened = await openData(sql);
  const logEvents: [string, string, string][] = [];
  reopened.data.onLogChange((table, station, id) => logEvents.push([table, station, id]));
  // Read before backfill finishes so the reactive $slack-said cache is primed with stale data.
  const before = reopened.data.slackSaid(ST, "s1");
  assert.equal(before.length, 1);
  assert.equal(before[0]!.bot, false);

  await run(reopened.data.logNumbersEnsured);
  // Reactive slack log notification MUST have fired so views and caches refresh!
  assert.deepEqual(logEvents, [["slack", ST, "s1"]], "background backfill must emit slack log change notification");
  const after = reopened.data.slackSaid(ST, "s1");
  assert.equal(after.length, 2);
  assert.equal(after[0]!.bot, true);
  assert.equal(after[1]!.to, "G1/2.0");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]), [[SLACK_SAID_BOT_BACKFILL_DONE]]);
  reopened.runner.shutdown();
});

test("ML-DSA-87 keygen matches Rust/OpenSSL test vector for 0x42*32 seed", () => {
  const seed42 = new Uint8Array(32).fill(0x42);
  const pq = makeClientHubPqKey(seed42);
  // Pinned against client/shell/src/tests.rs::mldsa87_matches_openssl_and_rejects_invalid_inputs (OpenSSL 3.5 + Rust ml-dsa).
  assert.equal(pq.pkSha256, "45a9a541defc3959ee916f5fa0a692dd5fb2141256e8ae59d700cf1fea16aafa");
});

test("chat_counts waits for maintenance across restarts, including read-only opens", async () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  const first = await openData(sql);
  await run(first.data.logNumbersEnsured);
  first.runner.shutdown();
  const marker = () => sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_COUNTS_REMAKE]);
  assert.deepEqual(marker(), []);
  sql.run("INSERT INTO chat(station,id,archived,ord,project,state,json,made) VALUES (?,'c',0,1,'A','run','{}',5)", [ST]);
  assert.deepEqual(sql.all("SELECT n,run FROM chat_counts"), [[1, 1]]);
  const old = String(sql.all("SELECT sql FROM sqlite_master WHERE name='chat_made_set'")[0]![0])
    .replace(countsBeforeDerive, "").replace(" AND old.json IS NOT new.json", "");
  sql.exec("DROP TRIGGER chat_counts_put; DROP TRIGGER chat_counts_drop; DROP TRIGGER chat_counts_set; DROP TRIGGER chat_made_set; DROP TABLE chat_counts");
  sql.exec(old);
  const version = Number(sql.all("PRAGMA user_version")[0]![0]);
  const all = sql.all.bind(sql);
  const queries: string[] = [];
  sql.all = (q, params) => {
    queries.push(q);
    return all(q, params);
  };
  const check = (data: Data, ready: boolean) => {
    queries.length = 0;
    assert.deepEqual(data.chatCounted(CHAT_READS.projectSummary, { station: ST }), [["A", 1, 1, 0, 0, 0, 0, 0]]);
    assert.ok(queries.some((q) => ready ? /FROM chat_counts/.test(q) : /FROM chat AS c INDEXED BY chat_group/.test(q)));
  };
  const readOnly = async (ready: boolean) => {
    sql.exec("PRAGMA user_version = 99");
    const changes = () => all("SELECT total_changes(), (SELECT schema_version FROM pragma_schema_version)");
    const before = changes();
    const ro = await openData(sql);
    check(ro.data, ready);
    ro.runner.shutdown();
    assert.deepEqual(changes(), before);
    sql.exec("PRAGMA user_version = " + version);
  };
  await readOnly(false);
  queries.length = 0;
  const upgrade = await openData(sql);
  assert.deepEqual(queries.filter((q) => /\bFROM chat\b/i.test(q) && !/LIMIT 1\b/i.test(q)), []);
  assert.deepEqual(marker(), [["1"]]);
  assert.deepEqual(all("SELECT key FROM meta WHERE key = ?", [CHAT_REMAKE]), []);
  assert.deepEqual(all("SELECT n FROM chat_counts"), []);
  check(upgrade.data, false);
  upgrade.runner.shutdown();
  await readOnly(false);
  const restart = await openData(sql);
  check(restart.data, false);
  await run(restart.data.logNumbersEnsured);
  assert.deepEqual(marker(), []);
  assert.deepEqual(all("SELECT n,run FROM chat_counts"), [[1, 1]]);
  check(restart.data, true);
  restart.runner.shutdown();
  await readOnly(true);
  const drop = String(all("SELECT sql FROM sqlite_master WHERE name='chat_counts_drop'")[0]![0]);
  sql.exec("DROP TRIGGER chat_counts_drop; CREATE TRIGGER chat_counts_drop AFTER DELETE ON chat BEGIN SELECT 1; END");
  await readOnly(false);
  sql.exec("DROP TRIGGER chat_counts_drop");
  sql.exec(drop);

  // Old cores omit made and may REPLACE an existing row without firing its DELETE trigger.
  sql.exec("PRAGMA recursive_triggers = OFF");
  sql.run("INSERT OR REPLACE INTO chat(station,id,archived,ord,project,state,json) VALUES (?,'c',0,1,'A','run','{}')", [ST]);
  assert.deepEqual(all("SELECT sum(n) FROM chat_counts"), [[2]]);
  await readOnly(false);
  const legacy = await openData(sql);
  assert.deepEqual(marker(), [["1"]]);
  await run(legacy.data.logNumbersEnsured);
  assert.deepEqual(marker(), []);
  assert.deepEqual(all("SELECT sum(n) FROM chat_counts"), [[1]]);
  legacy.runner.shutdown();
});
