import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLOUD_CHANNEL_SRC = readFileSync(
  join(ROOT, "pion/station-main/packages/station_connects/src/cloud_channel.pion"),
  "utf8",
);

function extractStringsBetween(src: string, startMarker: string, endMarker: string): string[] {
  const s = src.indexOf(startMarker);
  const e = src.indexOf(endMarker, s);
  assert.ok(s >= 0 && e > s, `markers not found: ${startMarker} .. ${endMarker}`);
  return [...src.slice(s, e).matchAll(/"((?:\\.|[^"\\])*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
}

function openMockStationDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sessions (
      key TEXT PRIMARY KEY,
      runtime TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      ws TEXT,
      archived_at INTEGER
    );
    CREATE TABLE threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      home TEXT NOT NULL
    );
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread INTEGER NOT NULL,
      n INTEGER NOT NULL,
      ts TEXT,
      kind TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      text TEXT,
      at INTEGER NOT NULL
    );
    CREATE TABLE deliveries (
      thread INTEGER NOT NULL,
      n INTEGER NOT NULL,
      session TEXT NOT NULL,
      delivered_at INTEGER
    );
  `);
  return db;
}

function installCloudChannelSchema(db: DatabaseSync): void {
  const schemaSql = extractStringsBetween(
    CLOUD_CHANNEL_SRC,
    "pub let CLOUD_CHANNEL_SCHEMA_SQL",
    "pub let CLOUD_CHANNEL_OUTBOX_MIGRATE_SQLS",
  ).join("");
  const migrateSqls = extractStringsBetween(
    CLOUD_CHANNEL_SRC,
    "pub let CLOUD_CHANNEL_OUTBOX_MIGRATE_SQLS",
    "pub fn cloud_channel_session_key",
  );
  db.exec(schemaSql);
  for (const sql of migrateSqls) {
    try {
      db.exec(sql);
    } catch (err) {
      if (!String(err).includes("duplicate column")) throw err;
    }
  }
}

test("pion CMFT SQLite: mcp_only trigger skips outbox while channel_outbound and legacy channel:* enqueue with exact thread_key", () => {
  const db = openMockStationDb();
  installCloudChannelSchema(db);

  // 1. mcp_only station session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (1, 'channel:cmft:router:p1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 100, 'sys', '{}', '{}', 'station', '', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (1, 1, '1001', 'message', 'agent', 'internal thought', 1001);
  `);

  // 2. mcp_only connect-namespaced session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (2, 'channel:c:conn-1:cmft:router:p1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:c:conn-1:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 100, 'sys', '{}', '{}', 'connect', 'conn-1', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (2, 1, '1002', 'message', 'agent', 'connect internal thought', 1002);
  `);

  // 3. legacy v1 channel_outbound session -> 1 row with canonical thread_key
  db.exec(`
    INSERT INTO threads(id, home) VALUES (3, 'channel:legacy:v1');
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at)
    VALUES ('channel:legacy:v1', 'legacy:v1', 'channel_outbound', 1, '', '{}', '{}', 'station', '', 1000);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (3, 1, '1003', 'message', 'agent', 'legacy reply', 1003);
  `);

  // 4. legacy channel:* with no cloud_channel_sessions row -> 1 row
  db.exec(`
    INSERT INTO threads(id, home) VALUES (4, 'channel:legacy:norow');
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (4, 1, '1004', 'message', 'agent', 'norow reply', 1004);
  `);

  // 5. personal non-channel session -> 0 rows
  db.exec(`
    INSERT INTO threads(id, home) VALUES (5, 'chat:personal-1');
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at)
    VALUES (5, 1, '1005', 'message', 'agent', 'personal reply', 1005);
  `);

  const rows = db
    .prepare("SELECT id, thread_key, chat_key, text FROM cloud_channel_outbox ORDER BY at ASC")
    .all() as Array<{ id: string; thread_key: string; chat_key: string; text: string }>;
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => [r.thread_key, r.chat_key, r.text]),
    [
      ["legacy:v1", "channel:legacy:v1", "legacy reply"],
      ["legacy:norow", "channel:legacy:norow", "norow reply"],
    ],
  );
});

test("pion CMFT SQLite: mid-turn steer provenance union uses strict (delivered_at, rowid) watermark to exclude prior turns even within the same ms", () => {
  const db = openMockStationDb();
  installCloudChannelSchema(db);
  const ck = "channel:c:conn-1:cmft:router:p1";
  db.exec(`
    INSERT INTO threads(id, home) VALUES (1, '${ck}');
    INSERT INTO cloud_channel_inbound(id, chat_key, thread_key, metadata_json, at) VALUES
      ('m-prev', '${ck}', 'cmft:router:p1', '{"source_message_id":"src-prev","project_id":"p1"}', 1000),
      ('m-1',    '${ck}', 'cmft:router:p1', '{"source_message_id":"src-1","project_id":"p1"}', 1000),
      ('m-2',    '${ck}', 'cmft:router:p1', '{"source_message_id":"src-2","project_id":"p1"}', 1050),
      ('m-pend', '${ck}', 'cmft:router:p1', '{"source_message_id":"src-undelivered","project_id":"p1"}', 1090);
    INSERT INTO entries(thread, n, ts, kind, author_kind, text, at) VALUES
      (1, 1, 'm-prev', 'message', 'person', 'old', 1000),
      (1, 2, 'm-1',    'message', 'person', 'turn start', 1000),
      (1, 3, 'm-2',    'message', 'person', 'mid-turn steer', 1050),
      (1, 4, 'm-pend', 'message', 'person', 'not yet delivered', 1090);
    INSERT INTO deliveries(thread, n, session, delivered_at) VALUES
      (1, 1, '${ck}', 1000);
  `);

  // Snapshot watermark at `setRunning(true)` BEFORE Turn 2's `markDelivered` runs!
  const wm = db
    .prepare(
      "SELECT delivered_at, rowid AS rid FROM deliveries WHERE session = ? AND delivered_at IS NOT NULL ORDER BY delivered_at DESC, rowid DESC LIMIT 1",
    )
    .get(ck) as { delivered_at: number; rid: number };
  assert.equal(wm.delivered_at, 1000);

  // Deliver m-1 at the EXACT SAME millisecond (1000), then steer m-2 at 1050, leave m-pend NULL.
  db.exec(`
    INSERT INTO deliveries(thread, n, session, delivered_at) VALUES
      (1, 2, '${ck}', 1000),
      (1, 3, '${ck}', 1050),
      (1, 4, '${ck}', NULL);
  `);

  const unionRows = db
    .prepare(
      "SELECT c.metadata_json FROM entries e " +
        "JOIN deliveries d ON d.thread = e.thread AND d.n = e.n " +
        "JOIN cloud_channel_inbound c ON c.id = e.ts " +
        "WHERE d.session = ? AND d.delivered_at IS NOT NULL " +
        "AND (d.delivered_at > ? OR (d.delivered_at = ? AND d.rowid > ?)) " +
        "ORDER BY e.n ASC",
    )
    .all(ck, wm.delivered_at, wm.delivered_at, wm.rid) as Array<{ metadata_json: string }>;
  const ids = unionRows.map((r) => (JSON.parse(r.metadata_json) as { source_message_id: string }).source_message_id);
  assert.deepEqual(ids, ["src-1", "src-2"]);
});

test("pion CMFT SQLite: startup hydrate skips stations without table and skips transport='connect' & archived sessions", () => {
  // Fresh unrelated station DB has no cloud_channel_sessions table -> sqlite_master probe returns undefined.
  const fresh = openMockStationDb();
  const hasTable = fresh
    .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'cloud_channel_sessions' LIMIT 1")
    .get();
  assert.equal(hasTable, undefined);

  // Station with mixed sessions: only active non-connect sessions hydrate on startup.
  const db = openMockStationDb();
  installCloudChannelSchema(db);
  db.exec(`
    INSERT INTO sessions(key, runtime, ws, archived_at) VALUES
      ('channel:cmft:router:p1', 'claude', 'ws-1', NULL),
      ('channel:cmft:worker:archived', 'claude', 'ws-1', 1500),
      ('channel:c:conn-1:cmft:router:p2', 'claude', 'ws-1', NULL);
    INSERT INTO cloud_channel_sessions(chat_key, thread_key, outbound_mode, context_rev, system_instructions, session_mcp_json, meta_json, transport, connect_id, updated_at) VALUES
      ('channel:cmft:router:p1', 'cmft:router:p1', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp"}}', '{}', 'station', '', 1000),
      ('channel:cmft:worker:archived', 'cmft:worker:archived', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp"}}', '{}', 'station', '', 1000),
      ('channel:c:conn-1:cmft:router:p2', 'cmft:router:p2', 'mcp_only', 1, '', '{"cft":{"type":"http","url":"https://cue.example/mcp","auth":"bearer"}}', '{}', 'connect', 'conn-1', 1000);
  `);
  const hydrated = db
    .prepare(
      "SELECT c.chat_key, c.transport FROM cloud_channel_sessions c " +
        "JOIN sessions s ON s.key = c.chat_key " +
        "WHERE c.transport != 'connect' AND s.archived_at IS NULL AND length(c.session_mcp_json) > 2",
    )
    .all() as Array<{ chat_key: string; transport: string }>;
  assert.deepEqual(
    hydrated.map((r) => [r.chat_key, r.transport]),
    [["channel:cmft:router:p1", "station"]],
  );
});

function resolvePionReaderBinary(): string | null {
  const candidates = [
    process.env.STILLFAIL_PION_READER,
    join(ROOT, "pion/station/_build/stillfail-pion"),
    join(ROOT, "pion/station/_build/stillfail-pion.exe"),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const PION_READER = resolvePionReaderBinary();

test(
  "pion CMFT SQLite: real builders_usage::Counter populates usage_totals from Claude transcript with non-zero tokens and zero double-counting",
  { skip: PION_READER === null ? "STILLFAIL_PION_READER not set and pion/station/_build/stillfail-pion absent" : false },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "sf-cmft-usage-"));
    let child: ReturnType<typeof spawn> | null = null;
    let db: DatabaseSync | null = null;
    try {
      const dataDir = join(root, "data");
      const homeDir = join(root, "home");
      const wsDir = join(root, "ws");
      const claudeHome = join(homeDir, ".claude");
      const slug = wsDir.replace(/[^A-Za-z0-9]/g, "-");
      const projDir = join(claudeHome, "projects", slug);
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(projDir, { recursive: true });

      const dbPath = join(dataDir, "stillfail.db");
      const openedDb = new DatabaseSync(dbPath);
      db = openedDb;
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE sessions (
          key TEXT PRIMARY KEY,
          connect TEXT NOT NULL DEFAULT 'channel',
          scope TEXT NOT NULL DEFAULT 'channel',
          title TEXT,
          created_by TEXT,
          runtime TEXT NOT NULL,
          original_runtime TEXT,
          profile TEXT NOT NULL,
          model TEXT,
          workspace TEXT NOT NULL,
          cwd TEXT,
          runtime_session_id TEXT,
          running INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_active_at INTEGER NOT NULL DEFAULT 0,
          archived_at INTEGER,
          ws TEXT
        );
        CREATE TABLE threads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          surface TEXT NOT NULL DEFAULT 'channel',
          channel TEXT NOT NULL DEFAULT 'channel',
          thread_ts TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL DEFAULT 0,
          home TEXT
        );
        CREATE TABLE entries (
          thread INTEGER NOT NULL,
          n INTEGER NOT NULL,
          kind TEXT NOT NULL DEFAULT 'message',
          ts TEXT,
          author_kind TEXT NOT NULL DEFAULT 'person',
          author TEXT NOT NULL DEFAULT '',
          text TEXT,
          at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (thread, n)
        );
        CREATE TABLE deliveries (
          thread INTEGER NOT NULL,
          n INTEGER NOT NULL,
          session TEXT NOT NULL,
          delivered_at INTEGER
        );
        CREATE TABLE thread_sessions (
          thread INTEGER NOT NULL,
          session TEXT NOT NULL,
          connect TEXT NOT NULL,
          joined_at INTEGER NOT NULL,
          left_at INTEGER,
          PRIMARY KEY (thread, session)
        );
        CREATE TABLE runtime_sessions (
          session_key TEXT NOT NULL,
          id TEXT NOT NULL,
          profile TEXT,
          at INTEGER NOT NULL,
          runtime TEXT,
          PRIMARY KEY (session_key, id)
        );
        CREATE TABLE turns (
          id TEXT PRIMARY KEY,
          session_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          profile TEXT,
          person TEXT,
          thread INTEGER
        );
        CREATE INDEX turns_by_session ON turns (session_key, started_at);
        CREATE INDEX turns_ended ON turns (ended_at);
        CREATE TABLE usage (
          id TEXT PRIMARY KEY,
          at INTEGER NOT NULL,
          session TEXT NOT NULL,
          turn TEXT,
          thread INTEGER,
          person TEXT,
          profile TEXT,
          runtime TEXT NOT NULL,
          model TEXT,
          subagent INTEGER NOT NULL DEFAULT 0,
          fast INTEGER NOT NULL DEFAULT 0,
          input INTEGER NOT NULL,
          cache_read INTEGER NOT NULL,
          cache_write INTEGER NOT NULL,
          cache_write_long INTEGER NOT NULL,
          output INTEGER NOT NULL,
          calls INTEGER NOT NULL DEFAULT 1,
          context INTEGER,
          context_window INTEGER,
          gen_ms INTEGER NOT NULL DEFAULT 0,
          gen_output INTEGER NOT NULL DEFAULT 0,
          rollup_counted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE usage_files (
          path TEXT PRIMARY KEY,
          session TEXT,
          offset INTEGER NOT NULL,
          model TEXT,
          counter_cutoff INTEGER,
          counter_anchor TEXT,
          speed TEXT
        );
        CREATE TABLE usage_counter (
          id INTEGER PRIMARY KEY CHECK(id=1),
          since INTEGER NOT NULL,
          through INTEGER NOT NULL
        );
        CREATE TABLE usage_totals (
          session TEXT NOT NULL,
          runtime TEXT NOT NULL,
          model TEXT NOT NULL,
          fast INTEGER NOT NULL,
          calls INTEGER NOT NULL,
          input INTEGER NOT NULL,
          cache_read INTEGER NOT NULL,
          cache_write INTEGER NOT NULL,
          cache_write_long INTEGER NOT NULL,
          output INTEGER NOT NULL,
          PRIMARY KEY (session, runtime, model, fast)
        ) WITHOUT ROWID;
        CREATE TRIGGER usage_totals_add AFTER INSERT ON usage BEGIN
          INSERT INTO usage_totals (session, runtime, model, fast, calls, input, cache_read, cache_write, cache_write_long, output)
          VALUES (NEW.session, NEW.runtime, COALESCE(NEW.model, ''), NEW.fast, NEW.calls, NEW.input, NEW.cache_read, NEW.cache_write, NEW.cache_write_long, NEW.output)
          ON CONFLICT (session, runtime, model, fast) DO UPDATE SET
            calls = calls + excluded.calls,
            input = input + excluded.input,
            cache_read = cache_read + excluded.cache_read,
            cache_write = cache_write + excluded.cache_write,
            cache_write_long = cache_write_long + excluded.cache_write_long,
            output = output + excluded.output;
        END;
        CREATE TRIGGER usage_totals_drop AFTER DELETE ON usage BEGIN
          UPDATE usage_totals SET
            calls = calls - OLD.calls,
            input = input - OLD.input,
            cache_read = cache_read - OLD.cache_read,
            cache_write = cache_write - OLD.cache_write,
            cache_write_long = cache_write_long - OLD.cache_write_long,
            output = output - OLD.output
          WHERE session = OLD.session AND runtime = OLD.runtime AND model = COALESCE(OLD.model, '') AND fast = OLD.fast;
        END;
        CREATE TRIGGER usage_totals_grow AFTER UPDATE OF output ON usage WHEN NEW.output <> OLD.output BEGIN
          UPDATE usage_totals SET output = output + NEW.output - OLD.output
          WHERE session = NEW.session AND runtime = NEW.runtime AND model = COALESCE(NEW.model, '') AND fast = NEW.fast;
        END;
      `);

      const ck = "channel:cmft:router:p1";
      const sid = "claude-sid-cmft-e2e";
      db.prepare(
        "INSERT INTO usage_counter(id, since, through) VALUES (1, 0, ?)",
      ).run(1796180000000);
      db.prepare(
        "INSERT INTO sessions(key, runtime, profile, model, workspace, cwd, runtime_session_id, running, created_at) VALUES (?, 'claude', 'p1', 'claude-sonnet-4-5', ?, ?, ?, 0, ?)",
      ).run(ck, wsDir, wsDir, sid, 1796180000000);
      db.prepare(
        "INSERT INTO runtime_sessions(session_key, id, profile, at, runtime) VALUES (?, ?, 'p1', ?, 'claude')",
      ).run(ck, sid, 1796180000000);
      db.prepare(
        "INSERT INTO turns(id, session_key, kind, started_at, ended_at, profile) VALUES ('t-1', ?, 'user', ?, ?, 'p1')",
      ).run(ck, 1796180000000, 1796180005000);

      // Write real Claude JSONL with TWO streaming assistant blocks sharing the SAME `message.id`!
      const trPath = join(projDir, `${sid}.jsonl`);
      writeFileSync(
        trPath,
        [
          JSON.stringify({ type: "user", message: { role: "user", content: "check status" }, timestamp: "2026-12-02T05:00:00.000Z" }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-02T05:00:01.000Z",
            message: {
              id: "msg_turn1_dup",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: "Checking..." }],
              usage: { input_tokens: 1200, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, output_tokens: 110 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-02T05:00:02.000Z",
            message: {
              id: "msg_turn1_dup",
              model: "claude-sonnet-4-5",
              content: [{ type: "tool_use", id: "tu_1", name: "cft__im_api_send", input: {} }],
              usage: { input_tokens: 1200, cache_read_input_tokens: 500, cache_creation_input_tokens: 200, output_tokens: 340 },
            },
          }),
        ].join("\n") + "\n",
      );

      const proc = spawn(PION_READER!, ["--builder", "usage-counter", "--db", dbPath], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      child = proc;
      const rl = createInterface({ input: proc.stdout! });
      const nextAnswer = () =>
        new Promise<Record<string, unknown>>((resolveAnswer, rejectAnswer) => {
          rl.once("line", (line) => {
            try {
              resolveAnswer(JSON.parse(line) as Record<string, unknown>);
            } catch (err) {
              rejectAnswer(err);
            }
          });
          proc.once("error", rejectAnswer);
        });

      const readTotals = () =>
        openedDb
          .prepare(
            "SELECT COALESCE(SUM(input), 0) AS inp, COALESCE(SUM(output), 0) AS outp, COALESCE(SUM(cache_read), 0) AS cr, COALESCE(SUM(cache_write + cache_write_long), 0) AS cw FROM usage_totals WHERE session = ?",
          )
          .get(ck) as { inp: number; outp: number; cr: number; cw: number };

      // Turn 1 count (exact same ask shape as `cmft_usage_build_ask_json`)
      const p1 = nextAnswer();
      child.stdin!.write(
        JSON.stringify({
          id: 1,
          dataDir,
          started: 1796180006000,
          homes: [claudeHome],
          only: [ck],
        }) + "\n",
      );
      const ans1 = await p1;
      assert.equal(ans1.error, undefined, `usage-counter error: ${JSON.stringify(ans1)}`);
      assert.ok(Number(ans1.added) >= 1, `expected added >= 1, got ${JSON.stringify(ans1)}`);

      const t1 = readTotals();
      // Strictly non-zero AND zero double-counting across two blocks with the same message.id!
      assert.deepEqual(
        [t1.inp, t1.outp, t1.cr, t1.cw],
        [1200, 340, 500, 200],
      );

      // Turn 2: append new assistant message, run counter again, verify exact incremental delta
      appendFileSync(
        trPath,
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-02T05:00:10.000Z",
          message: {
            id: "msg_turn2",
            model: "claude-sonnet-4-5",
            content: [{ type: "text", text: "Done." }],
            usage: { input_tokens: 800, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 160 },
          },
        }) + "\n",
      );
      const p2 = nextAnswer();
      child.stdin!.write(
        JSON.stringify({
          id: 2,
          dataDir,
          started: 1796180015000,
          homes: [claudeHome],
          only: [ck],
        }) + "\n",
      );
      const ans2 = await p2;
      assert.equal(ans2.error, undefined);
      const t2 = readTotals();
      assert.deepEqual(
        [t2.inp - t1.inp, t2.outp - t1.outp, t2.cr - t1.cr, t2.cw - t1.cw],
        [800, 160, 100, 50],
      );

      child.stdin!.end();
      await new Promise<void>((r) => child!.once("close", () => r()));
      child = null;
      db.close();
      db = null;
    } finally {
      try { child?.kill(); } catch {}
      try { db?.close(); } catch {}
      rmSync(root, { recursive: true, force: true });
    }
  },
);
