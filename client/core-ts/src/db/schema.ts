// An account's database: its tables, and the migrations that bring a database to this version, in
// order, by `PRAGMA user_version`. A database a newer core wrote (its version past ours) is opened to be read only.
//
// Each table keeps the station's payload of a row as JSON (`json`), passed through as it is, so a field a station adds
// needs no migration; next to it, the columns the core finds, sorts and filters rows by, and the fields that change
// often on their own (a thread's read position), which are columns only and updated in place.
import { CHAT_COUNTS_REMAKE, madeStart, oldMadeStart, countsTable, countsTriggers, refillCounts } from "./chat-counts.ts";
import type { StepCtx, Stepped } from "./maintenance.ts";
import TASKS_JSON from "./maintenance.json" with { type: "json" };
import { MD_LAYOUT } from "./md-layout.ts";
import type { Sql, SqlRow, SqlValue } from "../host.ts";

/// Only the synchronous creation of an empty account uses this connection. Even an optional
/// install can lose the whole transaction (SQLITE_FULL). A savepoint at the top of the stack
/// lets us check that on error without starting another transaction. If gone, fail every
/// subsequent statement, including COMMIT, with the original error even if a store caught it.
export class CreatingAccount implements Sql {
  readonly #sql: Sql;
  #lost?: { error: unknown };

  get entryGeneration(): number | undefined { return this.#sql.entryGeneration; }

  constructor(sql: Sql) {
    this.#sql = sql;
    sql.exec("SAVEPOINT creating");
  }

  #call<T>(fn: () => T): T {
    if (this.#lost) throw this.#lost.error;
    try {
      return fn();
    } catch (error) {
      try {
        this.#sql.exec("RELEASE creating; SAVEPOINT creating");
      } catch {
        this.#lost = { error };
      }
      throw error;
    }
  }

  exec(q: string): void { this.#call(() => this.#sql.exec(q)); }
  run(q: string, params?: readonly SqlValue[]): number { return this.#call(() => this.#sql.run(q, params)); }
  all(q: string, params?: readonly SqlValue[]): SqlRow[] { return this.#call(() => this.#sql.all(q, params)); }
  close(): void { this.#sql.close(); }

  atomic<T>(fn: () => T): T {
    // Shadow the outer marker so an error probe cannot release the step itself.
    this.exec("SAVEPOINT schema_step; SAVEPOINT creating");
    try {
      const result = fn();
      this.exec("RELEASE schema_step");
      return result;
    } catch (error) {
      try {
        this.exec("ROLLBACK TO schema_step; RELEASE schema_step");
      } catch {
        this.#lost ??= { error };
      }
      throw error;
    }
  }
}

/// Standalone installs own their transaction. During account creation each can still fail
/// independently, without committing the surrounding migration and other installs.
export function schemaStep<T>(sql: Sql, fn: () => T): T {
  if (sql instanceof CreatingAccount) return sql.atomic(fn);
  sql.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    sql.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      sql.exec("ROLLBACK");
    } catch {
      // SQLite already rolled back.
    }
    throw error;
  }
}

/// The version this core writes.
export const VERSION = 1;

/// One-shot read-only snapshot of `sqlite_master` tables, indexes and triggers, shared across all `ensure*` checks on
/// open so steady-state cold opens perform zero write transactions and avoid redundant `sqlite_master` queries.
/// Invariant: no `ensure*` step may drop or alter a table, index, or trigger that a later step's fast path expects to
/// exist based on this snapshot.
export type SchemaSnapshot = {
  tables: Map<string, string>;
  indexes: Map<string, string>;
  triggers: Map<string, string>;
};

export function readSchemaSnapshot(sql: Sql): SchemaSnapshot {
  const tables = new Map<string, string>();
  const indexes = new Map<string, string>();
  const triggers = new Map<string, string>();
  for (const r of sql.all("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND sql IS NOT NULL")) {
    const type = String(r[0]);
    const name = String(r[1]);
    const body = String(r[2]);
    if (type === "table") tables.set(name, body);
    else if (type === "index") indexes.set(name, body);
    else if (type === "trigger") triggers.set(name, body);
  }
  return { tables, indexes, triggers };
}

/// Each migration takes a database from the version before it to its own (index + 1).
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- The account's own: its /v1/me ('me'), its signed-in devices ('login_sessions'), an operator's lists ('admin/<list>').
  CREATE TABLE IF NOT EXISTS account_doc (name TEXT PRIMARY KEY, json TEXT NOT NULL, confirmed INTEGER);
  CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, json TEXT NOT NULL, confirmed INTEGER);

  -- A station's single answers: its overview, footprint, usage.
  CREATE TABLE IF NOT EXISTS station (
    address TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL, confirmed INTEGER,
    PRIMARY KEY (address, kind)
  );
  CREATE TABLE IF NOT EXISTS slack_app (station TEXT NOT NULL, connect TEXT NOT NULL, json TEXT NOT NULL, confirmed INTEGER, PRIMARY KEY (station, connect));

  -- Which of a station's lists have been read (an empty one is not one never read), when, and how often its rows changed.
  CREATE TABLE IF NOT EXISTS list (station TEXT NOT NULL, list TEXT NOT NULL, confirmed INTEGER, rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, list));

  -- The chats the viewer's sidebar lists (archived = 0) and the archived ones (1), as GET /chats gives them.
  -- (desk: what the 奏 page listed; no longer written, left so that an older core reading the database still can.)
  CREATE TABLE IF NOT EXISTS chat (
    station TEXT NOT NULL, id TEXT NOT NULL, archived INTEGER NOT NULL, ord REAL NOT NULL,
    thread INTEGER, session TEXT, client_key TEXT,
    last_active INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER,
    unread INTEGER, mine INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
    tone TEXT, asks INTEGER NOT NULL DEFAULT 0, desk INTEGER NOT NULL DEFAULT 0,
    json TEXT NOT NULL,
    PRIMARY KEY (station, archived, id)
  );
  CREATE INDEX IF NOT EXISTS chat_recent ON chat (archived, pinned_at DESC, last_active DESC);
  CREATE INDEX IF NOT EXISTS chat_ord ON chat (station, archived, ord);
  CREATE INDEX IF NOT EXISTS chat_thread ON chat (station, thread) WHERE thread IS NOT NULL;
  CREATE INDEX IF NOT EXISTS chat_session ON chat (station, session);
  CREATE INDEX IF NOT EXISTS chat_running ON chat (station) WHERE running = 1;
  CREATE INDEX IF NOT EXISTS chat_marked ON chat (station) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
  CREATE INDEX IF NOT EXISTS chat_desk ON chat (station) WHERE archived = 0 AND desk = 1;

  -- Agents: the summary (GET /sessions, session events), listed while not archived; the detail (GET /sessions/:key) but
  -- its threads, which are the thread rows it takes part in (thread_member).
  CREATE TABLE IF NOT EXISTS session (
    station TEXT NOT NULL, key TEXT NOT NULL, listed INTEGER NOT NULL DEFAULT 0, ord REAL NOT NULL DEFAULT 0,
    last_active INTEGER, process TEXT, connect TEXT, archived_at INTEGER, turns INTEGER,
    summary TEXT, detail TEXT,
    PRIMARY KEY (station, key)
  );
  CREATE INDEX IF NOT EXISTS session_listed ON session (station, listed, ord);

  -- Threads (GET /threads, a session's detail, thread events); last, read and unread are columns only.
  CREATE TABLE IF NOT EXISTS thread (
    station TEXT NOT NULL, id INTEGER NOT NULL, listed INTEGER NOT NULL DEFAULT 0,
    last INTEGER, read INTEGER, unread INTEGER,
    sort_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0,
    surface TEXT, first_member TEXT,
    json TEXT NOT NULL,
    PRIMARY KEY (station, id)
  );
  CREATE INDEX IF NOT EXISTS thread_listed ON thread (station, listed, sort_at DESC, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS thread_first ON thread (station, first_member);
  CREATE TABLE IF NOT EXISTS thread_member (station TEXT NOT NULL, session TEXT NOT NULL, thread INTEGER NOT NULL, PRIMARY KEY (station, session, thread));
  CREATE INDEX IF NOT EXISTS thread_member_thread ON thread_member (station, thread);

  -- A thread's messages and a session's transcript, item by item.
  CREATE TABLE IF NOT EXISTS entry (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS transcript (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, session, i)) WITHOUT ROWID;

  -- Jobs: as each is now (job events, a session's detail), open = among the station's open ones (GET /jobs, with chat).
  CREATE TABLE IF NOT EXISTS job (
    station TEXT NOT NULL, id TEXT NOT NULL, session TEXT, open INTEGER NOT NULL DEFAULT 0, ord REAL NOT NULL DEFAULT 0,
    chat TEXT, json TEXT NOT NULL,
    PRIMARY KEY (station, id)
  );
  CREATE INDEX IF NOT EXISTS job_open ON job (station, open, ord);

  -- What this device did and its station has not confirmed yet (views/local.ts), and what is being written here.
  CREATE TABLE IF NOT EXISTS outbox (station TEXT NOT NULL, thread INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread));
  CREATE TABLE IF NOT EXISTS pending (key TEXT PRIMARY KEY, station TEXT NOT NULL, json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS first (station TEXT NOT NULL, session TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, session));
  CREATE TABLE IF NOT EXISTS changing (station TEXT NOT NULL, id INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, id));
  CREATE TABLE IF NOT EXISTS draft (station TEXT NOT NULL, chat TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, chat));

  -- What this device keeps of a workspace: a new chat's picks (choose.ts), chats' links (refs.ts).
  CREATE TABLE IF NOT EXISTS workspace_pref (workspace TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (workspace, key));
  `,
];

// An entry's part in what was said (`e` the entry row): whether it says something (a message, or an edit of one), the
// message it is of, when that was said (a message's own time), and its words.
const kind = (e: string) => `json_extract(${e}.json, '$.kind')`;
const SAYS = (e: string) => `(${kind(e)} = 'message' OR (${kind(e)} = 'edit' AND json_type(${e}.json, '$.target') = 'integer'))`;
const SEQ = (e: string) => `(CASE ${kind(e)} WHEN 'message' THEN ${e}.n ELSE json_extract(${e}.json, '$.target') END)`;
const AT = (e: string) => `(CASE ${kind(e)} WHEN 'message' THEN json_extract(${e}.json, '$.at') END)`;
const TEXT = (e: string) => `coalesce(CASE json_type(${e}.json, '$.text') WHEN 'text' THEN json_extract(${e}.json, '$.text') END, '')`;
// The latest words win, whichever came first (a thread's older pages are read after its newer ones).
const UPSERT = `ON CONFLICT (station, thread, seq) DO UPDATE SET
  text = CASE WHEN excluded.n >= said.n THEN excluded.text ELSE said.text END,
  n = max(said.n, excluded.n),
  at = coalesce(excluded.at, said.at)`;

/// Covering partial index over edits in `entry` so `said_drop` and edit lookups read `(target, kind, n)` without scanning the thread.
const ENTRY_EDIT_INDEX =
  "CREATE INDEX IF NOT EXISTS entry_edit ON entry (station, thread, json_extract(json, '$.target'), json_extract(json, '$.kind')) WHERE json_extract(json, '$.kind') = 'edit'";
const ENTRY_EDIT_SQL =
  "CREATE INDEX entry_edit ON entry (station, thread, json_extract(json, '$.target'), json_extract(json, '$.kind')) WHERE json_extract(json, '$.kind') = 'edit'";
/// Covering partial index over people's messages in `entry` so `chatOutline` reads `(n, at, author, fromBot)` without table lookups.
const ENTRY_PERSON_INDEX =
  "CREATE INDEX IF NOT EXISTS entry_person ON entry (station, thread, n, json_extract(json, '$.at'), json_extract(json, '$.author'), json_extract(json, '$.fromBot'), json_extract(json, '$.kind'), json_extract(json, '$.authorKind')) WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person'";
const ENTRY_PERSON_SQL =
  "CREATE INDEX entry_person ON entry (station, thread, n, json_extract(json, '$.at'), json_extract(json, '$.author'), json_extract(json, '$.fromBot'), json_extract(json, '$.kind'), json_extract(json, '$.authorKind')) WHERE json_extract(json, '$.kind') = 'message' AND json_extract(json, '$.authorKind') = 'person'";
const SAID_STATION_AT_INDEX = "CREATE INDEX IF NOT EXISTS said_station_at ON said (station, at DESC, seq DESC)";
/// `meta` key for resumable `said.fill` backfill (`'1'` or JSON `[station, thread, n]`); absent when done.
export const SAID_FILL_KEY = "said_fill";
/// Sentinel returned by `ensureSaidOnOpen` when `said.fill` is queued after first views.
export const SAID_FILL = "said.fill";
const SLACK_SAID_AT_INDEX = "CREATE INDEX IF NOT EXISTS slack_said_at ON slack_said (station, session, at, dest)";
/// Durable resumable state in `meta` for the `slack_said` `bot` / `group` / `comma` backfill:
/// missing or `""` starts from the first `(station, session)` in `transcript`, JSON `[station, session]` resumes after
/// that session, and `"done"` marks completion (0 writes on steady-state cold open).
export const SLACK_SAID_BOT_BACKFILL_KEY = "slack_said_bot_backfill";
export const SLACK_SAID_BOT_BACKFILL_DONE = "done";
/// Durable resumable cursors in `meta` for `slack.fill`, `slack.who`, and `slack.identity` (E3 ②③); absent when done.
export const SLACK_FILL_KEY = "slack_fill";
export const SLACK_WHO_FILL_KEY = "slack_who_fill";
export const SLACK_IDENTITY_FILL_KEY = "slack_identity_fill";
const SLACK_SAID_USER_INDEX = "CREATE INDEX IF NOT EXISTS slack_said_user ON slack_said (station, user)";

/// Trigger keeping `said` up to date on `entry` deletes; uses a covering `entry_edit` subquery so deleting an entry
/// on the `WITHOUT ROWID` `entry` table avoids scanning the entire thread.
const SAID_DROP_TRIGGER = `CREATE TRIGGER IF NOT EXISTS said_drop AFTER DELETE ON entry WHEN ${SAYS("old")}
      BEGIN
        DELETE FROM said WHERE station = old.station AND thread = old.thread AND seq = ${SEQ("old")} AND n = old.n;
        INSERT INTO said (station, thread, seq, n, at, text)
        SELECT * FROM (
          SELECT e.station, e.thread, e.n AS seq, e.n, ${AT("e")}, ${TEXT("e")} FROM entry e
          WHERE e.station = old.station AND e.thread = old.thread AND e.n = ${SEQ("old")} AND ${kind("e")} = 'message'
          UNION ALL
          SELECT e.station, e.thread, json_extract(e.json, '$.target'), e.n, NULL, ${TEXT("e")} FROM entry e
          WHERE e.station = old.station AND e.thread = old.thread AND e.n IN (
            SELECT e2.n FROM entry e2
            WHERE e2.station = old.station AND e2.thread = old.thread
              AND json_extract(e2.json, '$.target') = ${SEQ("old")}
              AND json_extract(e2.json, '$.kind') = 'edit'
          )
        )
        WHERE NOT EXISTS (SELECT 1 FROM said WHERE station = old.station AND thread = old.thread AND seq = ${SEQ("old")})
        ORDER BY 4
        ${UPSERT};
      END`;

/// Upgrades or creates `entry_edit` in place inside a best-effort atomic transaction so a full disk leaves any
/// existing index intact. Zero-write no-op when `entry_edit` already matches `ENTRY_EDIT_SQL`.
export function ensureEntryEditIndex(sql: Sql): void {
  const existing = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0]?.[0];
  const editWas = typeof existing === "string" ? existing : undefined;
  if (editWas !== undefined && spaced(editWas) === spaced(ENTRY_EDIT_SQL)) return;
  try {
    schemaStep(sql, () => {
      if (editWas !== undefined) sql.exec("DROP INDEX entry_edit;");
      sql.exec(`${ENTRY_EDIT_INDEX};`);
    });
  } catch {
    // Keep using the existing indexes.
  }
}

/// Upgrades or creates `entry_person` in place inside a best-effort atomic transaction so a full disk leaves any
/// existing index intact. Zero-write no-op when `entry_person` already matches `ENTRY_PERSON_SQL`.
export function ensureEntryPersonIndex(sql: Sql): void {
  const existing = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0]?.[0];
  const personWas = typeof existing === "string" ? existing : undefined;
  if (personWas !== undefined && spaced(personWas) === spaced(ENTRY_PERSON_SQL)) return;
  try {
    schemaStep(sql, () => {
      if (personWas !== undefined) sql.exec("DROP INDEX entry_person;");
      sql.exec(`${ENTRY_PERSON_INDEX};`);
    });
  } catch {
    // Keep using the existing indexes.
  }
}

/// What was said in the threads, for finding messages by their words (`said`): each message's latest text (an edit's
/// replaces it), kept by triggers on `entry`, so whatever writes entries keeps it, a core that knows nothing of it too.
/// Searched by scanning it (a few MB of words: no index, as a workspace's search builds none). Not a migration (a
/// version bump would leave an older core the database only to read): made where missing at every open, filled once
/// from the entries held.
export function ensureSaid(sql: Sql, snapshot?: SchemaSnapshot): void {
  ensureSaidInner(sql, snapshot, false);
}

/// Cold-open variant of `ensureSaid`: when `said` is already usable, defers expensive large-table index upgrades
/// (`entry_person` rebuild over `entry`, `said_station_at` over `said`) to the post-first-views background queue
/// whenever the target table is non-empty, returning deferred index names. Empty tables still index synchronously (<1 ms).
export function ensureSaidOnOpen(sql: Sql, snapshot?: SchemaSnapshot): string[] {
  return ensureSaidInner(sql, snapshot, true);
}

function ensureSaidInner(sql: Sql, snapshot: SchemaSnapshot | undefined, deferNonEmpty: boolean): string[] {
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const hasSaid = snap.tables.has("said");
  const hasLegacy =
    snap.tables.has("said_index") ||
    snap.triggers.has("said_index_put") ||
    snap.triggers.has("said_index_drop") ||
    snap.triggers.has("said_index_set");
  const personWas = snap.indexes.get("entry_person");
  const personOk = personWas !== undefined && spaced(personWas) === spaced(ENTRY_PERSON_SQL);
  const editWas = snap.indexes.get("entry_edit");
  const editOk = editWas !== undefined && spaced(editWas) === spaced(ENTRY_EDIT_SQL);
  const dropWas = snap.triggers.get("said_drop");
  const dropOk = dropWas !== undefined && dropWas.includes("e.n IN (");
  const hasStationAt = snap.indexes.has("said_station_at");
  const coreReady =
    hasSaid &&
    !hasLegacy &&
    snap.triggers.has("said_put");
  if (coreReady && dropOk && editOk && personOk && hasStationAt) {
    return [];
  }
  // When `said` is already present and usable, upgrade `said_drop` (O(1) DDL, never clears/backfills `said`) and
  // upgrade/create `entry_edit`, `entry_person`, and `said_station_at`. On cold open, defer non-empty table indexes
  // to the background queue so version upgrades never block startup.
  if (coreReady) {
    const deferred: string[] = [];
    const upgradeDropNow = !dropOk;
    const entryEmpty = (!editOk || !personOk)
      ? (!deferNonEmpty || sql.all("SELECT 1 FROM entry WHERE station >= '' LIMIT 1").length === 0)
      : false;
    const buildEditNow = !editOk && entryEmpty;
    const buildPersonNow = !personOk && entryEmpty;
    const buildStationAtNow = !hasStationAt && (!deferNonEmpty || sql.all("SELECT 1 FROM said WHERE station >= '' LIMIT 1").length === 0);
    if (!editOk && !buildEditNow) deferred.push("entry_edit");
    if (!personOk && !buildPersonNow) deferred.push("entry_person");
    if (!hasStationAt && !buildStationAtNow) deferred.push("said_station_at");
    if (upgradeDropNow || buildEditNow || buildPersonNow || buildStationAtNow) {
      try {
        schemaStep(sql, () => {
          if (upgradeDropNow) {
            if (dropWas !== undefined) sql.exec("DROP TRIGGER IF EXISTS said_drop;");
            sql.exec(`${SAID_DROP_TRIGGER};`);
          }
          if (buildEditNow) {
            if (editWas !== undefined) sql.exec("DROP INDEX IF EXISTS entry_edit;");
            sql.exec(`${ENTRY_EDIT_INDEX};`);
          }
          if (buildPersonNow) {
            if (personWas !== undefined) sql.exec("DROP INDEX entry_person;");
            sql.exec(`${ENTRY_PERSON_INDEX};`);
          }
          if (buildStationAtNow) sql.exec(`${SAID_STATION_AT_INDEX};`);
        });
      } catch {
        // Keep using the existing triggers/indexes.
      }
    }
    return deferred;
  }
  const had = hasSaid;
  const deferred: string[] = [];
  const entryEmpty = !deferNonEmpty || sql.all("SELECT 1 FROM entry WHERE station >= '' LIMIT 1").length === 0;
  schemaStep(sql, () => {
    if (dropWas !== undefined && !dropOk) sql.exec("DROP TRIGGER IF EXISTS said_drop");
    if (editWas !== undefined && !editOk && entryEmpty) sql.exec("DROP INDEX IF EXISTS entry_edit");
    if (personWas !== undefined && !personOk && entryEmpty) sql.exec("DROP INDEX entry_person");
    sql.exec(`
      CREATE TABLE IF NOT EXISTS said (
        id INTEGER PRIMARY KEY, station TEXT NOT NULL, thread INTEGER NOT NULL, seq INTEGER NOT NULL,
        n INTEGER NOT NULL, at INTEGER, text TEXT NOT NULL,
        UNIQUE (station, thread, seq)
      );
      CREATE TRIGGER IF NOT EXISTS said_put AFTER INSERT ON entry WHEN ${SAYS("new")}
      BEGIN
        INSERT INTO said (station, thread, seq, n, at, text) VALUES (new.station, new.thread, ${SEQ("new")}, new.n, ${AT("new")}, ${TEXT("new")})
        ${UPSERT};
      END;
      -- The entry a message's words came from gone: its words are those of what is left of it (nothing, when it went).
      ${SAID_DROP_TRIGGER};
    `);
    const saidEmpty = !deferNonEmpty || !had || sql.all("SELECT 1 FROM said WHERE station >= '' LIMIT 1").length === 0;
    if (!hasStationAt) {
      if (saidEmpty) sql.exec(SAID_STATION_AT_INDEX);
      else deferred.push("said_station_at");
    }
    if (!editOk) {
      if (entryEmpty) sql.exec(ENTRY_EDIT_INDEX);
      else deferred.push("entry_edit");
    }
    if (!personOk) {
      if (entryEmpty) sql.exec(ENTRY_PERSON_INDEX);
      else deferred.push("entry_person");
    }
    if (!had) {
      if (!deferNonEmpty) {
        // Synchronous open (tests): backfill oldest first.
        sql.exec(`
          INSERT INTO said (station, thread, seq, n, at, text)
          SELECT e.station, e.thread, ${SEQ("e")}, e.n, ${AT("e")}, ${TEXT("e")} FROM entry e
          WHERE ${SAYS("e")}
          ORDER BY e.station, e.thread, e.n
          ${UPSERT};
        `);
      } else if (!entryEmpty) {
        sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [SAID_FILL_KEY]);
        deferred.push(SAID_FILL);
      }
    }
  });
  dropSaidIndex(sql);
  return deferred;
}

/// One paginated step of `said.fill` (E3 ①): pages `entry` by composite primary key `(station, thread, n)` using a
/// JSON cursor stored in `meta['said_fill']` (`'1'` starts from the first row; absent when finished).
export function saidFillStep(sql: Sql, limit: number): boolean {
  const n = Math.max(1, limit);
  const row = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SAID_FILL_KEY]);
  if (row.length === 0) return false;
  const raw = String(row[0]![0]);
  let cursor: [string, number, number] | null = null;
  if (raw !== "1" && raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === "string" && typeof parsed[1] === "number" && typeof parsed[2] === "number") {
        cursor = [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      cursor = null;
    }
  }
  const page = cursor === null
    ? sql.all("SELECT station, thread, n FROM entry WHERE station >= '' ORDER BY station, thread, n LIMIT ?", [n])
    : sql.all(
        "SELECT station, thread, n FROM entry WHERE (station, thread, n) > (?, ?, ?) ORDER BY station, thread, n LIMIT ?",
        [cursor[0], cursor[1], cursor[2], n],
      );
  if (page.length === 0) {
    sql.run("DELETE FROM meta WHERE key = ?", [SAID_FILL_KEY]);
    return false;
  }
  const last = page[page.length - 1]!;
  const end: [string, number, number] = [String(last[0]), Number(last[1]), Number(last[2])];
  if (cursor === null) {
    sql.run(
      `INSERT INTO said (station, thread, seq, n, at, text)
       SELECT e.station, e.thread, ${SEQ("e")}, e.n, ${AT("e")}, ${TEXT("e")} FROM entry e
       WHERE (e.station, e.thread, e.n) <= (?, ?, ?) AND ${SAYS("e")}
       ORDER BY e.station, e.thread, e.n
       ${UPSERT}`,
      end,
    );
  } else {
    sql.run(
      `INSERT INTO said (station, thread, seq, n, at, text)
       SELECT e.station, e.thread, ${SEQ("e")}, e.n, ${AT("e")}, ${TEXT("e")} FROM entry e
       WHERE (e.station, e.thread, e.n) > (?, ?, ?) AND (e.station, e.thread, e.n) <= (?, ?, ?) AND ${SAYS("e")}
       ORDER BY e.station, e.thread, e.n
       ${UPSERT}`,
      [cursor[0], cursor[1], cursor[2], end[0], end[1], end[2]],
    );
  }
  if (page.length < n) {
    sql.run("DELETE FROM meta WHERE key = ?", [SAID_FILL_KEY]);
    return false;
  }
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SAID_FILL_KEY, JSON.stringify(end)]);
  return true;
}

/// What the chat list reads of a station's overview, the JSON `j` (views.ts #chats), as SQL: who the viewer is in Slack
/// (`slackUsers`, its strings), each connect's id, kind, connection state and Slack workspace and Feishu domain (a row's
/// signature, its menu's links there; one not an object as it is), and how many agents its station runs (`running`, its
/// state's line and the glyph's count). A field not there is null. Made by SQLite itself, so that the triggers below
/// keep it whoever writes the overview; `ORDER BY` keeps each list in its order; json() takes a subquery's answer as
/// JSON again (a scalar subquery loses that it is, and would be put in as a string). `j` is qualified by its table:
/// json_each has a hidden column `json` of its own.
export const overviewPartOf = (j: string) => `json_object(
  'running', ${j} -> '$.counts.running',
  'interrupted', ${j} -> '$.interrupted',
  'features', ${j} -> '$.features',
  'move', ${j} -> '$.move',
  'slackUsers', CASE WHEN json_type(${j}, '$.slackUsers') = 'array'
    THEN json((SELECT json_group_array(u.value ORDER BY u.key) FROM json_each(${j}, '$.slackUsers') AS u WHERE u.type = 'text'))
    ELSE json_array() END,
  'connects', CASE WHEN json_type(${j}, '$.connects') = 'array'
    THEN json((SELECT json_group_array(CASE c.type WHEN 'object' THEN json_object(
        'id', c.value -> '$.id',
        'kind', c.value -> '$.kind',
        'connection', CASE json_type(c.value, '$.connection') WHEN 'object'
          THEN json_object('state', c.value -> '$.connection.state', 'workspace', c.value -> '$.connection.workspace')
          ELSE c.value -> '$.connection' END,
        'feishu', CASE json_type(c.value, '$.feishu') WHEN 'object'
          THEN json_object('domain', c.value -> '$.feishu.domain')
          ELSE c.value -> '$.feishu' END)
      ELSE ${j} -> c.fullkey END ORDER BY c.key) FROM json_each(${j}, '$.connects') AS c))
    ELSE json_array() END)`;

/// What a station's row reads of its overview, the JSON `j` (views.ts rowOf, OverviewRow), as SQL: its `viewer` and
/// `counts`, its `disk` and `drive` where they are not null, each as the overview has it, one absent left out; NULL
/// where the overview is not an object. Kept apart from the chat list's part (`station_part.row`), which the list reads
/// and parses for every station of a workspace as it is first shown: the row's fields in it made that 1.4-1.7 KB a
/// station for 0.8-1.1 KB (the real-size workspace), and the list's first answer later by as much.
export const overviewRowOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json((SELECT json_group_object(k.value, ${j} -> ('$.' || k.value)) FROM json_each('["viewer","counts","disk","drive","autoChats","features"]') AS k
      WHERE json_type(${j}, '$.' || k.value) IS NOT NULL AND (k.value IN ('viewer', 'counts') OR json_type(${j}, '$.' || k.value) <> 'null')))
    END`;

/// What a chat's page reads of its station's overview, the JSON `j` (views.ts #chatOverview: its agents' connects,
/// `#peopleOf`, `#shown`, `#whereIn`, `#sentElsewhere`, its station's update and context, the `beta` features it runs:
/// `canTerminal`), as SQL: its `connects`, `disk`, `slackUsers`, `updates`, `feedback`, `context`, `features`, `move`,
/// `continueFailed` and `cancelRefill`, each as the overview has it, one absent left out; NULL
/// where the overview is not an object. Kept apart from the list's part and the row's (`station_part.chat`): a chat's
/// first answer read the whole overview of its station (25-27 KB of the real-size workspace's). Its agents' accounts
/// are not in it: each agent's own profile is read alone (overviewProfilesOf).
export const overviewChatOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json((SELECT json_group_object(k.value, ${j} -> ('$.' || k.value)) FROM json_each('["connects","disk","slackUsers","updates","feedback","context","features","move","continueFailed","cancelRefill"]') AS k
      WHERE json_type(${j}, '$.' || k.value) IS NOT NULL))
    END`;

/// The fields of an overview a chat's page reads (overviewChatOf), for where it is made of an overview in the core (one
/// shown with what is being done to it here: data.ts overviewChat).
export const OVERVIEW_CHAT = ["connects", "disk", "slackUsers", "updates", "feedback", "context", "features", "move", "continueFailed", "cancelRefill"] as const;

/// An overview's profiles (the JSON `j`), each whole, by its id, as SQL: what a chat's agent reads of the one it runs
/// on, read by its key (account.ts overviewProfile: `profiles -> '$."<id>"'`, SQLite taking that one of them), never
/// the station's every profile (13 KB of the 17 of a chat's part, #5634, for its one or two agents); `{}` where it has
/// none. A profile with no id is no agent's.
export const overviewProfilesOf = (j: string) => `CASE WHEN json_type(${j}, '$.profiles') = 'array'
    THEN json((SELECT json_group_object(p.value ->> '$.id', json(p.value)) FROM json_each(${j}, '$.profiles') AS p
      WHERE p.type = 'object' AND json_type(p.value, '$.id') = 'text'))
    ELSE json_object() END`;

/// The stations a station took the place of, as its overview says (`copies.formerly`, its strings), the JSON `j`, as
/// SQL: what a link to a chat of one of them is taken to (views.ts `stationNow`), read of every station of a
/// workspace as a chat with links in it is made; `[]` where it says none. Kept in a column of its own
/// (`station_part.formerly`): read of the chat's part, it was 17 KB parsed a station for these few bytes.
export const overviewFormerlyOf = (j: string) => `CASE WHEN json_type(${j}, '$.copies.formerly') = 'array'
    THEN json((SELECT json_group_array(f.value ORDER BY f.key) FROM json_each(${j}, '$.copies.formerly') AS f WHERE f.type = 'text'))
    ELSE json_array() END`;

/// What the workspace's profiles read of a station's overview, the JSON `j` (views.ts `#profilesView`: profiles.ts
/// `workspaceProfiles`, and the machines' own logins offered beside them), as SQL: its `profiles` in their order, its
/// `sharing` (and whether a share can follow the workspace's whitelist, `shareAllowAuto`, and whether it is on that whitelist,
/// `autoChats`), its `mesh` (whether still.fail cloud reached it) and its `machineLogins`, each as the overview has it, one
/// absent left out; NULL where the overview is not an object. Kept in a column of its own (`station_part.profiled`):
/// the list read every station's whole overview and decorated a copy of it for these (15 of the 32 ms the core spent
/// after a workspace was switched to on 小屏, in Hermes on a Mac Studio, 2026-11-12).
export const overviewProfiledOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json((SELECT json_group_object(o.key, ${j} -> o.fullkey) FROM json_each(${j}) AS o
      WHERE o.key IN ('profiles', 'sharing', 'shareAllowAuto', 'autoChats', 'mesh', 'machineLogins')))
    END`;

/// The station's own software of an overview, the JSON `j` (its `updates`' entry of id `station`), as SQL: what the
/// workspace's offer of its stations' newer releases reads (views/station-updates.ts): what runs and what is out (of
/// which channel), whether it updates itself (and whether that is held by a local override, or waits on conditions of
/// its own: `autoWhen`), can be updated from here and how its update goes, each as the overview has it (null where it
/// says none); NULL where it lists no such entry. Kept in a column of its own (`station_part.software`): read of
/// the overview, every station's whole for a few fields, as the sidebar's offer stands on every screen.
export const overviewSoftwareOf = (j: string) => `(SELECT json_object('version', u.value -> '$.version', 'latest', u.value -> '$.latest',
      'newer', u.value -> '$.newer', 'channel', u.value -> '$.channel', 'auto', u.value -> '$.auto', 'updatable', u.value -> '$.updatable', 'state', u.value -> '$.state',
      'percent', u.value -> '$.percent', 'progress', u.value -> '$.progress', 'message', u.value -> '$.message', 'overridden', u.value -> '$.overridden', 'autoWhen', u.value -> '$.autoWhen', 'builtAt', ${j} -> '$.builtAt')
    FROM json_each(CASE json_type(${j}, '$.updates') WHEN 'array' THEN ${j} ELSE '{"updates":[]}' END, '$.updates') AS u
    WHERE u.type = 'object' AND json_type(u.value, '$.id') = 'text' AND json_extract(u.value, '$.id') = 'station' LIMIT 1)`;

/// The fields of an overview the workspace's profiles read (overviewProfiledOf), for where they are made of an overview
/// in the core (one shown with what is being done to it here: data.ts overviewProfiled).
export const OVERVIEW_PROFILED = ["profiles", "sharing", "shareAllowAuto", "autoChats", "mesh", "machineLogins"] as const;

/// What the connects' list and a connect's page read of a station's overview, the JSON `j` (views.ts connectsPartOf,
/// #connectOf), as SQL: its `connects` and `slackApps` (each `[]` where not a list), whether it has a profile
/// (`profiled`: true where the overview is not an object, as nothing can be said of it) and whether its connects may
/// change runtime (`connectRuntimeChange`), the workspace's connect directory as it knows it (`directory`, the
/// overview's `connectDirectory`: where a station that is down shows its connects), and the platforms it offers a
/// connect on (`platforms`, forms.ts connectPlatforms, in its order). Kept in a column of its own (`station_part.connects`): the settings page
/// read every station's whole overview for these, some 150 KB of a phone's each, as it first opened.
export const overviewConnectsOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json_object(
      'connects', json(CASE json_type(${j}, '$.connects') WHEN 'array' THEN ${j} -> '$.connects' ELSE '[]' END),
      'slackApps', json(CASE json_type(${j}, '$.slackApps') WHEN 'array' THEN ${j} -> '$.slackApps' ELSE '[]' END),
      'profiled', json(CASE WHEN json_type(${j}, '$.profiles') = 'array' AND json_type(${j}, '$.profiles[0]') IS NOT NULL THEN 'true' ELSE 'false' END),
      'connectRuntimeChange', json(CASE json_type(${j}, '$.connectRuntimeChange') WHEN 'true' THEN 'true' ELSE 'false' END),
      'directory', json(CASE json_type(${j}, '$.connectDirectory') WHEN 'array' THEN ${j} -> '$.connectDirectory' ELSE '[]' END),
      'platforms', json('["slack"' ||
        CASE json_type(${j}, '$.feishuRegistrations') WHEN 'array' THEN ',"feishu"' ELSE '' END ||
        CASE WHEN json_type(${j}, '$.weixin') = 'true' OR json_type(${j}, '$.weixinRegistrations') = 'array' THEN ',"weixin"' ELSE '' END ||
        CASE json_type(${j}, '$.telegram') WHEN 'true' THEN ',"telegram"' ELSE '' END ||
        CASE json_type(${j}, '$.comma') WHEN 'true' THEN ',"comma"' ELSE '' END ||
        CASE json_type(${j}, '$.group') WHEN 'true' THEN ',"group"' ELSE '' END || ']'))
    ELSE json_object('connects', json('[]'), 'slackApps', json('[]'), 'profiled', json('true'), 'connectRuntimeChange', json('false'), 'directory', json('[]'), 'platforms', json('["slack"]')) END`;

/// What the settings' automatic decisions and archiving read of a station's overview, the JSON `j` (views.ts
/// `settings`, `stationPart` of these two; present.ts overview decorates them of themselves alone), as SQL: its
/// `automaticDecisions` and `archiving`, each as the overview has it, one absent left out; NULL where the overview is
/// not an object. Kept in a column of its own (`station_part.settings`): those pages read and decorated every
/// station's whole overview for them.
export const overviewSettingsOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json((SELECT json_group_object(k.value, ${j} -> ('$.' || k.value)) FROM json_each('["automaticDecisions","archiving"]') AS k
      WHERE json_type(${j}, '$.' || k.value) IS NOT NULL))
    END`;

/// The fields of an overview the settings read (overviewSettingsOf), for where they are made of an overview in the
/// core (one shown with what is being done to it here: data.ts overviewSettings).
export const OVERVIEW_SETTINGS = ["automaticDecisions", "archiving"] as const;

/// A station's active cloud origin (`mesh.origin` when `mesh.state` is not `removed`), kept in a column of its own
/// (`station_part.origin`) so `lockView` can detect monoid-migrated stations without reading whole overviews or
/// invalidating on chat/count ticks.
export const overviewOriginOf = (j: string) => `CASE WHEN json_type(${j}, '$.mesh.origin') = 'text' AND coalesce(${j} ->> '$.mesh.state', '') <> 'removed'
    THEN ${j} -> '$.mesh.origin'
    END`;

/// Lightweight summary of station-level system alerts (errored connects + login-expired or reauth-expiring profiles)
/// kept in `station_part.alerts` so `workspaceMarks` never reads `station_part_profiles` or full overviews on cold open.
/// Only profiles the accounts page would ask to sign in here count (pion/app sfpages accounts.pion `profile_keys`): never
/// another station's copy (`share.role` `user`, a pool's included), one turned off, a machine's, or a key alone. `at` is
/// when the check was read (`check.checkedAt`, the station's `ProfileCheck`), never now.
export const overviewAlertsOf = (j: string) => `CASE WHEN json_type(${j}) = 'object'
    THEN json_object(
      'connects', CASE WHEN json_type(${j}, '$.connects') = 'array'
        THEN json((SELECT json_group_array(json_object(
            'id', c.value -> '$.id',
            'name', c.value -> '$.name',
            'kind', c.value -> '$.kind',
            'state', c.value -> '$.connection.state',
            'error', CASE json_type(c.value, '$.connection.error') WHEN 'text' THEN c.value -> '$.connection.error' ELSE c.value -> '$.connection.lastError' END)
          ORDER BY c.key)
          FROM json_each(${j}, '$.connects') AS c
          WHERE c.type = 'object'
            AND json_type(c.value, '$.enabled') = 'true'
            AND json_type(c.value, '$.connection') = 'object'
            AND ((c.value ->> '$.connection.state') = 'error'
              OR ((c.value ->> '$.connection.state') = 'reconnecting' AND json_type(c.value, '$.connection.lastError') = 'text'))))
        ELSE json_array() END,
      'profiles', CASE WHEN json_type(${j}, '$.profiles') = 'array'
        THEN json((SELECT json_group_array(json_object(
            'id', p.value -> '$.id',
            'name', p.value -> '$.name',
            'runtime', p.value -> '$.runtime',
            'state', p.value -> '$.check.state',
            'at', CASE WHEN json_type(p.value, '$.check.checkedAt') IN ('integer', 'real') THEN p.value -> '$.check.checkedAt' ELSE p.value -> '$.check.at' END,
            'reauthAt', CASE WHEN json_type(p.value, '$.check.reauthAt') IN ('integer', 'real') THEN p.value -> '$.check.reauthAt' ELSE p.value -> '$.reauthAt' END)
          ORDER BY p.key)
          FROM json_each(${j}, '$.profiles') AS p
          WHERE p.type = 'object'
            AND coalesce(p.value ->> '$.share.role', '') <> 'user'
            AND coalesce(json_type(p.value, '$.enabled'), 'true') <> 'false'
            AND coalesce(json_type(p.value, '$.machine'), 'false') <> 'true'
            AND (coalesce(json_type(p.value, '$.access'), '') <> 'object'
              OR (p.value ->> '$.access.kind') IN ('subscription', 'service')
              OR json_type(p.value, '$.access.login') = 'true')
            AND ((p.value ->> '$.check.state') = 'login'
              OR json_type(p.value, '$.check.reauthAt') IN ('integer', 'real')
              OR json_type(p.value, '$.reauthAt') IN ('integer', 'real'))))
        ELSE json_array() END)
    ELSE json_object('connects', json_array(), 'profiles', json_array()) END`;

/// Small, frequently changing columns of an overview's part kept in `station_part`.
export const HOT_PART_COLUMNS: [string, (j: string) => string][] = [
  ["part", overviewPartOf],
  ["row", overviewRowOf],
  ["chat", overviewChatOf],
  ["formerly", overviewFormerlyOf],
  ["software", overviewSoftwareOf],
  ["connects", overviewConnectsOf],
  ["settings", overviewSettingsOf],
  ["origin", overviewOriginOf],
  ["alerts", overviewAlertsOf],
];
/// Large, cold profile columns kept apart in `station_part_profiles` so high-frequency `part`/`row`/`chat` updates
/// never rewrite 100–200 KB of unchanged profile overflow pages.
export const PROFILE_PART_COLUMNS: [string, (j: string) => string][] = [
  ["profiles", overviewProfilesOf],
  ["profiled", overviewProfiledOf],
];
/// Each column of an overview's part (`station_part` and `station_part_profiles`) and how SQLite makes it of the overview's JSON.
export const PART_COLUMNS: [string, (j: string) => string][] = [["part", overviewPartOf], ["row", overviewRowOf], ["chat", overviewChatOf], ["formerly", overviewFormerlyOf], ["profiles", overviewProfilesOf], ["profiled", overviewProfiledOf], ["software", overviewSoftwareOf], ["connects", overviewConnectsOf], ["settings", overviewSettingsOf], ["origin", overviewOriginOf], ["alerts", overviewAlertsOf]];
export const PROFILE_PART_SET = new Set(PROFILE_PART_COLUMNS.map(([c]) => c));
export const partTableOf = (column: string): "station_part" | "station_part_profiles" => (PROFILE_PART_SET.has(column) ? "station_part_profiles" : "station_part");
/// The revision of a column of the part (`<column>_rev`), beside it: raised by the triggers as its text changes, so that
/// a write is told what of the part changed by a few numbers, the texts not read (account.ts #overviewWritten). NULL
/// where no trigger of this core counted it (a row a core that knows nothing of them put in).
export const partRev = (column: string) => `${column}_rev`;
/// What makes each column of one part table (`station_part` or `station_part_profiles`) of the overview `j` (`address`
/// its station, `from` what the overview is read of; `key` the station as the second statement says it): the row kept
/// in place where there is one, each column's revision raised where its text is another; one put in now counted from 0.
const partPutTable = (table: string, cols: [string, (j: string) => string][], j: string, address: string, from: string, key: string): [string, string] => [
  `INSERT INTO ${table} (address, ${cols.map(([c]) => c).join(", ")}) SELECT ${address}, ${cols.map(([, of]) => of(j)).join(", ")} ${from}
        ON CONFLICT (address) DO UPDATE SET ${cols.map(([c]) => `${c} = excluded.${c}, ${partRev(c)} = coalesce(${table}.${partRev(c)}, 0) + (${table}.${c} IS NOT excluded.${c})`).join(", ")}
        WHERE ${cols.map(([c]) => `${table}.${c} IS NOT excluded.${c}`).join(" OR ")}`,
  `UPDATE ${table} SET ${cols.map(([c]) => `${partRev(c)} = 0`).join(", ")} WHERE address = ${key} AND ${partRev(cols[0][0])} IS NULL`,
];
// OFFSET prevents SQLite from flattening the subquery and parsing the overview for each field.
const partSource = "FROM (SELECT jsonb(new.json) AS j WHERE json_valid(new.json) LIMIT 1 OFFSET 0) AS s WHERE true";
const backfillSource = "FROM (SELECT address, jsonb(json) AS j FROM station WHERE address = ? AND kind = 'overview' AND json_valid(json) LIMIT 1 OFFSET 0) AS s WHERE true";

// A missing key and JSON null both extract as SQL NULL. Booleans also share their SQL values with integers.
const profileSource = () => {
  const changed = ["json_type(s.oj) IS NOT 'object'", "json_type(s.nj) IS NOT 'object'"];
  for (const field of OVERVIEW_PROFILED) {
    const path = `'$.${field}'`;
    changed.push(`json_type(s.oj, ${path}) IS NOT json_type(s.nj, ${path})`, `jsonb_extract(s.oj, ${path}) IS NOT jsonb_extract(s.nj, ${path})`);
  }
  return "FROM (SELECT CASE WHEN json_valid(old.json) THEN jsonb(old.json) END AS oj, CASE WHEN json_valid(new.json) THEN jsonb(new.json) END AS nj LIMIT 1 OFFSET 0) AS s WHERE s.nj IS NOT NULL AND (" + changed.join(" OR ") + ")";
};

const triggerPutTable = (table: string, cols: [string, (j: string) => string][], compare = false) =>
  partPutTable(table, cols, compare ? "s.nj" : "s.j", "new.address", compare ? profileSource() : partSource, "new.address").map((s) => `${s};`).join("\n        ");

/// The triggers keeping each overview's hot (`station_part`) and cold profile (`station_part_profiles`) parts as it
/// changes or goes, whoever writes it, by name, as sqlite_master keeps them (no `IF NOT EXISTS`: SQLite keeps the
/// statement without it). An overview that is not JSON has none.
const overviewTriggers = (): [string, string][] => [
  ["station_part_put", `CREATE TRIGGER station_part_put AFTER INSERT ON station WHEN new.kind = 'overview' AND new.made IS NULL
      BEGIN
        DELETE FROM station_part WHERE address = new.address AND NOT json_valid(new.json);
        ${triggerPutTable("station_part", HOT_PART_COLUMNS)}
      END`],
  // (each table's triggers its own, so one table's changed is made again alone: a core from before keeps its
  // `station_part_put` writing both, the rows the same as these make)
  ["station_part_profiles_put", `CREATE TRIGGER station_part_profiles_put AFTER INSERT ON station WHEN new.kind = 'overview' AND new.made IS NULL
      BEGIN
        DELETE FROM station_part_profiles WHERE address = new.address AND NOT json_valid(new.json);
        ${triggerPutTable("station_part_profiles", PROFILE_PART_COLUMNS)}
      END`],
  ["station_part_set", `CREATE TRIGGER station_part_set AFTER UPDATE OF json ON station WHEN new.kind = 'overview' AND old.json IS NOT new.json AND old.made IS new.made
      BEGIN
        DELETE FROM station_part WHERE address = new.address AND NOT json_valid(new.json);
        ${triggerPutTable("station_part", HOT_PART_COLUMNS)}
      END`],
  ["station_part_profiles_set", `CREATE TRIGGER station_part_profiles_set AFTER UPDATE OF json ON station WHEN new.kind = 'overview' AND old.json IS NOT new.json AND old.made IS new.made
      BEGIN
        DELETE FROM station_part_profiles WHERE address = new.address AND NOT json_valid(new.json);
        ${triggerPutTable("station_part_profiles", PROFILE_PART_COLUMNS, true)}
      END`],
  ["station_part_drop", `CREATE TRIGGER station_part_drop AFTER DELETE ON station WHEN old.kind = 'overview'
      BEGIN
        DELETE FROM station_part WHERE address = old.address;
      END`],
  // (a name of its own: a core from before the profiles' table makes `station_part_drop` again as its own, and this
  // one stays, so an overview it deletes leaves no profiles behind)
  ["station_part_profiles_drop", `CREATE TRIGGER station_part_profiles_drop AFTER DELETE ON station WHEN old.kind = 'overview'
      BEGIN
        DELETE FROM station_part_profiles WHERE address = old.address;
      END`],
];

/// The table an overview trigger keeps, by its name.
const partsTableOf = (trigger: string) => (trigger.startsWith("station_part_profiles_") ? "station_part_profiles" : "station_part");

/// A statement as compared with sqlite_master's: its spaces and line breaks one space.
const spaced = (s: string) => s.replace(/\s+/g, " ").trim();

// sqlite_master omits IF NOT EXISTS and the trailing semicolon.
export function chatCountsMatch(snapshot: SchemaSnapshot): boolean {
  return spaced(snapshot.tables.get("chat_counts") ?? "") === spaced(countsTable.replace(" IF NOT EXISTS", "").slice(0, -1)) &&
    countsTriggers.every(([name, sql]) => spaced(snapshot.triggers.get(name) ?? "") === spaced(sql));
}

/// Each station's overview's part the chat list reads (overviewPartOf), what a station's row reads (overviewRowOf, its
/// own column), what a chat's page reads (overviewChatOf), the stations it took the place of (overviewFormerlyOf), its
/// profiles by id (overviewProfilesOf) and what the workspace's profiles read of it (overviewProfiledOf), kept beside
/// it in `station_part` (small, frequent columns) and `station_part_profiles` (large, cold profile columns): they
/// read a few hundred bytes, or a chat's page some of the overview, not an overview of some 150 KB (nor walk its pages
/// to a column after it, nor rewrite 100–200 KB of unchanged profiles on every hot-column tick). Kept by triggers on
/// `station`, as `said` is, so a core that knows nothing of it (a web page still open from before, an app put back to
/// an older one) keeps it too: nothing it holds is older than its overview.
/// Each row is kept in place as the overview is written, each column beside its revision (partRev), raised where its
/// text is another, so a write is told what changed without a text read; an older core's triggers put the row in anew,
/// its revisions none, and what reads them takes that as anything changed.
/// (What is made of an overview and kept beside it, whether this core can read it, is db/kept.ts's.) Made where missing
/// at every open, as `said`; a trigger whose statement is not this core's (an earlier core's, without a column of
/// these) made again, the columns added where they are not there, and every part made again with them; overviews
/// from before get theirs at once, SQLite reading them itself (no overview crosses to the core). An older core opening
/// the database after keeps these triggers (one before the row's: it makes its own only where they are missing), or
/// makes its own again in place of them (one since: these are not its statements), every part with them, the columns
/// it does not know left empty: what is read of one is then made of the overview by SQLite as it is read (account.ts
/// #columnText), till this core opens it again. Either reads of a part the fields it knows (its `part`, as it was).
export function ensureOverviewParts(sql: Sql, snapshot?: SchemaSnapshot): void {
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const triggers = overviewTriggers();
  if (
    snap.tables.has("station_part") &&
    snap.tables.has("station_part_profiles") &&
    triggers.every(([name, statement]) => {
      const was = snap.triggers.get(name);
      return was !== undefined && spaced(was) === spaced(statement);
    })
  ) {
    const columns = new Set(sql.all("PRAGMA table_info(station_part)").map((r) => String(r[1])));
    const profileCols = new Set(sql.all("PRAGMA table_info(station_part_profiles)").map((r) => String(r[1])));
    const hotOk = HOT_PART_COLUMNS.every(([c]) => columns.has(c) && columns.has(partRev(c)));
    const profOk = PROFILE_PART_COLUMNS.every(([c]) => profileCols.has(c) && profileCols.has(partRev(c)));
    if (
      hotOk &&
      profOk &&
      sql.all("SELECT 1 FROM station s WHERE s.kind = 'overview' AND NOT EXISTS (SELECT 1 FROM station_part p WHERE p.address = s.address) LIMIT 1").length === 0 &&
      sql.all("SELECT 1 FROM station s WHERE s.kind = 'overview' AND NOT EXISTS (SELECT 1 FROM station_part_profiles p WHERE p.address = s.address) LIMIT 1").length === 0
    ) {
      return;
    }
  }
  schemaStep(sql, () => {
    // Pion changes made when it writes the projections itself. Other writers leave it alone.
    if (!sql.all("PRAGMA table_info(station)").some((r) => r[1] === "made")) {
      sql.exec("ALTER TABLE station ADD COLUMN made INTEGER");
    }
    sql.exec(`
      CREATE TABLE IF NOT EXISTS station_part (address TEXT PRIMARY KEY, part TEXT NOT NULL, row TEXT, chat TEXT, formerly TEXT, profiles TEXT);
      CREATE TABLE IF NOT EXISTS station_part_profiles (address TEXT PRIMARY KEY, profiles TEXT, profiles_rev INTEGER, profiled TEXT, profiled_rev INTEGER);
    `);
    const had = new Map(sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'station'").map((r) => [String(r[0]), String(r[1])]));
    // Each table made again alone: of the hot one, only its columns and triggers; of the profiles', only theirs.
    const remade = { station_part: false, station_part_profiles: false };
    // (a table an earlier core made: the columns it has not added, every part of it made again with them)
    for (const [table, cols] of [["station_part", HOT_PART_COLUMNS], ["station_part_profiles", PROFILE_PART_COLUMNS]] as const) {
      const columns = sql.all(`PRAGMA table_info(${table})`).map((r) => r[1]);
      for (const [column, type] of cols.flatMap(([c]) => [[c, "TEXT"], [partRev(c), "INTEGER"]])) {
        if (columns.includes(column)) continue;
        sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        remade[table] = true;
      }
    }
    for (const [name, statement] of overviewTriggers()) {
      const was = had.get(name);
      if (was !== undefined && spaced(was) === spaced(statement)) continue;
      if (was !== undefined) {
        sql.exec(`DROP TRIGGER ${name}`);
      }
      // Missing or outdated trigger on an existing table may have left its derived rows stale while an older writer ran.
      const table = partsTableOf(name);
      if (snap.tables.has(table)) remade[table] = true;
      sql.exec(statement);
    }
    // (an earlier core's parts: all made again, of the overviews, by SQLite, also shedding legacy profiles blobs from station_part)
    if (remade.station_part) sql.exec("DELETE FROM station_part");
    if (remade.station_part_profiles) sql.exec("DELETE FROM station_part_profiles");
    // (asked first by the rows' keys alone: an overview is read only where its part is missing)
    const missingHot = sql.all("SELECT s.address FROM station s WHERE s.kind = 'overview' AND NOT EXISTS (SELECT 1 FROM station_part p WHERE p.address = s.address)");
    const [putHot, countedHot] = partPutTable("station_part", HOT_PART_COLUMNS, "s.j", "s.address", backfillSource, "?");
    for (const [address] of missingHot) {
      sql.run(putHot, [address]);
      sql.run(countedHot, [address]);
    }
    const missingProfiles = sql.all("SELECT s.address FROM station s WHERE s.kind = 'overview' AND NOT EXISTS (SELECT 1 FROM station_part_profiles p WHERE p.address = s.address)");
    const [putProfiles, countedProfiles] = partPutTable("station_part_profiles", PROFILE_PART_COLUMNS, "s.j", "s.address", backfillSource, "?");
    for (const [address] of missingProfiles) {
      sql.run(putProfiles, [address]);
      sql.run(countedProfiles, [address]);
    }
  });
}

/// How this core derives a chat record's columns beyond those every core writes (CHAT_COLUMNS, `state`): another number
/// whenever one of them would come out otherwise of the same record, so that rows derived before are derived again.
/// `CHAT_MADE_ALT` is an equivalent marker that `PUT_CHAT`'s `ON CONFLICT DO UPDATE` alternates with `CHAT_MADE` so
/// `chat_made_set` (`WHEN old.made IS new.made AND old.json IS NOT new.json`) skips this core's own upserts while still catching in-place JSON
/// updates from older cores that leave `made` untouched.
export const CHAT_MADE = 5;
export const CHAT_MADE_ALT = -5;
/// `meta` key recording the `CHAT_MADE` version all rows have been derived to, or a JSON cursor
/// `[station, archived, id]` while `chat.derive` is paging through rows after a version bump.
export const CHAT_MADE_KEY = "chat_made";
/// Sentinel pushed into `ensureChatColumns`'s `later` array when more `chat` rows remain to derive after first views.
export const CHAT_DERIVE = "chat.derive";
/// Version-independent predicate of the partial index `chat_unmade` (P3).
export const CHAT_UNMADE_PRED = "made IS NULL";

/// The columns of a chat's record that SQLite makes of its JSON (`j`, an expression of it), as the record is put and as a
/// row another core put is derived again: whether it is hidden; whether an agent leads it (chat_create for itself: its
/// `opener.led`, shown in no list but from its opener's info); its title; whether it is marked archived, and when
/// (archive.ts: the mark's `at`, else its last activity; null where that is not a number); its project classification
/// (NULL unclassified, "" cross-project, non-empty project name). What reads by them reads what
/// the JS reading the record would (views.ts, archive.ts, fleet.ts): list-rows.test.ts holds each to it. What only the
/// core says of a record (`state`, `watched`: what its agents do, whether one keeps watch) is the core's (Derive).
export const CHAT_COLUMNS: [name: string, of: (j: string) => string][] = [
  ["hidden", (j) => `(json_type(${j}, '$.hidden') IS 'true')`],
  ["led", (j) => `(json_type(${j}, '$.opener.led') IS 'true')`],
  ["title", (j) => `(CASE json_type(${j}, '$.title') WHEN 'text' THEN json_extract(${j}, '$.title') END)`],
  ["archived_mark", (j) => `(json_type(${j}, '$.archived') IS 'object')`],
  ["archived_at", (j) => `(CASE WHEN json_type(${j}, '$.archived') IS NOT 'object' THEN NULL
    WHEN coalesce(json_type(${j}, '$.archived.at'), 'null') = 'null' THEN (CASE WHEN json_type(${j}, '$.lastActiveAt') IN ('integer', 'real') THEN json_extract(${j}, '$.lastActiveAt') END)
    WHEN json_type(${j}, '$.archived.at') IN ('integer', 'real') THEN json_extract(${j}, '$.archived.at') END)`],
  ["project", (j) => `(CASE json_type(${j}, '$.project') WHEN 'text' THEN json_extract(${j}, '$.project') END)`],
  ["origin_thread", (j) => `(CASE WHEN json_type(${j}, '$.origin.thread') IN ('integer', 'real') THEN json_extract(${j}, '$.origin.thread') END)`],
];

/// The chats each agent's session is among the agents of (its row's `agents[].key`), listed or archived: what finds the
/// chat a session takes part in without reading the station's rows (screens.ts chatOf, views.ts #ranFrom, fleet.ts).
/// Kept by triggers on `chat`, as `chat_row` is, so whoever writes a record (an older core too) keeps it.
const chatAgentKeysOf = (row: "new" | "old") => `SELECT json_extract(a.value, '$.key')
        FROM json_each(CASE json_type(${row}.json, '$.agents') WHEN 'array' THEN ${row}.json ELSE '{"agents":[]}' END, '$.agents') AS a
        WHERE json_type(CASE a.type WHEN 'object' THEN a.value ELSE '{}' END, '$.key') = 'text'`;
const chatAgentsOf = (row: "new" | "old") => `INSERT INTO chat_agent (station, session, archived, id)
        SELECT DISTINCT ${row}.station, json_extract(a.value, '$.key'), ${row}.archived, ${row}.id
        FROM json_each(CASE json_type(${row}.json, '$.agents') WHEN 'array' THEN ${row}.json ELSE '{"agents":[]}' END, '$.agents') AS a
        WHERE json_type(CASE a.type WHEN 'object' THEN a.value ELSE '{}' END, '$.key') = 'text'
          AND NOT EXISTS (SELECT 1 FROM chat_agent WHERE station = ${row}.station AND session = json_extract(a.value, '$.key') AND archived = ${row}.archived AND id = ${row}.id);`;
const chatTagsOf = (row: "new" | "old") => `INSERT OR REPLACE INTO chat_tag (tag, pinned_at, last_active, station, ord, id, archived, mine, hidden, led, watched, thread, session, project, state, tone, asks, unread, archived_at, archived_mark)
        SELECT DISTINCT t.value, ${row}.pinned_at, ${row}.last_active, ${row}.station, ${row}.ord, ${row}.id, ${row}.archived, ${row}.mine,
          coalesce(${row}.hidden, 0), coalesce(${row}.led, 0), coalesce(${row}.watched, 0),
          ${row}.thread, ${row}.session, ${row}.project, ${row}.state, ${row}.tone, coalesce(${row}.asks, 0), ${row}.unread,
          ${row}.archived_at, coalesce(${row}.archived_mark, 0)
        FROM json_each(CASE json_type(${row}.json, '$.tags') WHEN 'array' THEN ${row}.json ELSE '{"tags":[]}' END, '$.tags') AS t
        WHERE t.type = 'text' AND t.value <> '';`;
const chatTagsDerived = (row: "new" | "old") => `INSERT OR REPLACE INTO chat_tag (tag, pinned_at, last_active, station, ord, id, archived, mine, hidden, led, watched, thread, session, project, state, tone, asks, unread, archived_at, archived_mark)
        SELECT DISTINCT t.value, ${row}.pinned_at, ${row}.last_active, ${row}.station, ${row}.ord, ${row}.id, ${row}.archived, ${row}.mine,
          (json_type(${row}.json, '$.hidden') IS 'true'), (json_type(${row}.json, '$.opener.led') IS 'true'), coalesce(${row}.watched, 0),
          ${row}.thread, ${row}.session, (CASE json_type(${row}.json, '$.project') WHEN 'text' THEN json_extract(${row}.json, '$.project') END), ${row}.state, ${row}.tone, coalesce(${row}.asks, 0), ${row}.unread,
          ${CHAT_COLUMNS.find(([c]) => c === "archived_at")![1](`${row}.json`)}, (json_type(${row}.json, '$.archived') IS 'object')
        FROM json_each(CASE json_type(${row}.json, '$.tags') WHEN 'array' THEN ${row}.json ELSE '{"tags":[]}' END, '$.tags') AS t
        WHERE t.type = 'text' AND t.value <> '';`;
/// The tags a record names, each once (`chatTagsOf`'s rows' `tag`).
const chatTagNames = (row: "new" | "old") => `SELECT t.value FROM json_each(CASE json_type(${row}.json, '$.tags') WHEN 'array' THEN ${row}.json ELSE '{"tags":[]}' END, '$.tags') AS t
          WHERE t.type = 'text' AND t.value <> ''`;
/// The columns `chat_tag` copies of its record, as `chatTagsOf` puts them (each row's `tag` its own).
const CHAT_TAG_COPIED: [column: string, of: string][] = [
  ["pinned_at", "new.pinned_at"], ["last_active", "new.last_active"], ["ord", "new.ord"], ["mine", "new.mine"],
  ["hidden", "coalesce(new.hidden, 0)"], ["led", "coalesce(new.led, 0)"], ["watched", "coalesce(new.watched, 0)"],
  ["thread", "new.thread"], ["session", "new.session"], ["project", "new.project"], ["state", "new.state"], ["tone", "new.tone"],
  ["asks", "coalesce(new.asks, 0)"], ["unread", "new.unread"], ["archived_at", "new.archived_at"], ["archived_mark", "coalesce(new.archived_mark, 0)"],
];
/// A record's tag rows made what `DELETE` of them all and `chatTagsOf("new")` would make, writing only what differs:
/// the tags it no longer names (all of them where its key moved) go, those it still names are written only where a
/// column they copy moved, and only those it names anew come. The same tags said again (another order, a tag twice, no
/// column moved) write nothing.
const chatTagsMoved = `DELETE FROM chat_tag WHERE station = old.station AND archived = old.archived AND id = old.id
          AND (old.station IS NOT new.station OR old.archived IS NOT new.archived OR old.id IS NOT new.id OR tag NOT IN (${chatTagNames("new")}));
        UPDATE chat_tag SET ${CHAT_TAG_COPIED.map(([c, of]) => `${c} = ${of}`).join(", ")}
          WHERE station = new.station AND archived = new.archived AND id = new.id
          AND (${CHAT_TAG_COPIED.map(([c, of]) => `${c} IS NOT ${of}`).join(" OR ")})
          AND tag IN (${chatTagNames("new")});
        ${chatTagsOf("new").replace(/;$/, "")}
          AND NOT EXISTS (SELECT 1 FROM chat_tag AS h WHERE h.tag = t.value AND h.archived = new.archived AND h.station = new.station AND h.id = new.id);`;
/// `chat_tag_set` as it was made before `chatTagsMoved`: every tag row of the record deleted and put again. Its rows are
/// the same as those it makes now, so a database with it takes the new one without making `chat_tag` again.
const oldChatTagSetBody = `DELETE FROM chat_tag WHERE station = old.station AND archived = old.archived AND id = old.id;
        ${chatTagsOf("new")}`;
const chatTriggers = (): [string, string][] => [
  ["chat_agent_put", `CREATE TRIGGER chat_agent_put AFTER INSERT ON chat
      BEGIN
        DELETE FROM chat_agent WHERE station = new.station AND archived = new.archived AND id = new.id AND session NOT IN (${chatAgentKeysOf("new")});
        ${chatAgentsOf("new")}
      END`],
  ["chat_agent_set", `CREATE TRIGGER chat_agent_set AFTER UPDATE OF station, archived, id, json ON chat
      WHEN old.station IS NOT new.station OR old.archived IS NOT new.archived OR old.id IS NOT new.id OR (old.json -> '$.agents') IS NOT (new.json -> '$.agents')
      BEGIN
        DELETE FROM chat_agent WHERE station = old.station AND archived = old.archived AND id = old.id
          AND (old.station IS NOT new.station OR old.archived IS NOT new.archived OR old.id IS NOT new.id OR session NOT IN (${chatAgentKeysOf("new")}));
        ${chatAgentsOf("new")}
      END`],
  ["chat_agent_drop", `CREATE TRIGGER chat_agent_drop AFTER DELETE ON chat
      BEGIN
        DELETE FROM chat_agent WHERE station = old.station AND archived = old.archived AND id = old.id;
      END`],
  ["chat_tag_put", `CREATE TRIGGER chat_tag_put AFTER INSERT ON chat
      BEGIN
        DELETE FROM chat_tag WHERE station = new.station AND archived = new.archived AND id = new.id;
        ${chatTagsOf("new")}
      END`],
  ["chat_tag_set", `CREATE TRIGGER chat_tag_set AFTER UPDATE OF station, archived, id, pinned_at, last_active, ord, mine, hidden, led, watched, thread, session, project, state, tone, asks, unread, archived_at, archived_mark, json ON chat
      WHEN (old.made IS NOT new.made OR old.json IS new.json)
        AND (old.station IS NOT new.station OR old.archived IS NOT new.archived OR old.id IS NOT new.id
        OR old.pinned_at IS NOT new.pinned_at OR old.last_active IS NOT new.last_active OR old.ord IS NOT new.ord
        OR old.mine IS NOT new.mine OR old.hidden IS NOT new.hidden OR old.led IS NOT new.led OR old.watched IS NOT new.watched
        OR old.thread IS NOT new.thread OR old.session IS NOT new.session OR old.project IS NOT new.project OR old.state IS NOT new.state
        OR old.tone IS NOT new.tone OR old.asks IS NOT new.asks OR old.unread IS NOT new.unread
        OR old.archived_at IS NOT new.archived_at OR old.archived_mark IS NOT new.archived_mark
        OR (old.json -> '$.tags') IS NOT (new.json -> '$.tags'))
      BEGIN
        ${chatTagsMoved}
      END`],
  ["chat_tag_drop", `CREATE TRIGGER chat_tag_drop AFTER DELETE ON chat
      BEGIN
        DELETE FROM chat_tag WHERE station = old.station AND archived = old.archived AND id = old.id;
      END`],
  // (a record's JSON changed in place: this core's writer alternates `made` between CHAT_MADE and CHAT_MADE_ALT so
  // `old.made IS NOT new.made`; another core leaves `made` untouched, so its columns are made of it again at once, and
  // it is marked to be derived again at the next open; also refresh `chat_tag` since recursive_triggers is off)
  ...countsTriggers,
  ["chat_made_set", `${madeStart}
        UPDATE chat SET made = NULL, ${CHAT_COLUMNS.map(([c, of]) => `${c} = ${of("new.json")}`).join(", ")} WHERE rowid = new.rowid;
        DELETE FROM chat_tag WHERE station = new.station AND archived = new.archived AND id = new.id;
        ${chatTagsDerived("new")}
      END`],
];

/// What deriving a database's chat columns again took at its open (ensureChatColumns): the rows SQLite derived, those
/// whose JSON was read here (`state`), the bytes of that JSON. Zero where nothing was to be derived.
export type ChatColumnsMade = { rows: number; read: number; bytes: number };

/// The columns ensureChatColumns makes `chat_session` and `chat_thread` cover (the first schema made them of their keys
/// alone): of `chat_session` those `named` and `namedMany` read of a chat found by its session; of `chat_thread` those
/// `thread` and `overlaid` read of one found by its thread (else `chat_named_id`, covering them too, is walked instead,
/// of the station's rows).
const SESSION_COVERS = ["archived", "id", "ord", "title", "thread", "mine", "archived_mark"];
const THREAD_COVERS = ["archived", "ord", "id"];
const covers = (sql: string | undefined, columns: string[]): boolean => sql !== undefined && columns.every((c) => new RegExp(`[(,]\\s*${c}\\s*[,)]`).test(sql));
/// Whether `chat_session` keeps a session's chats in their order (`ord`, `id` after its keys), so a chat found by its
/// session reads its first without sorting them: the one index both cores keep for it (Pion's `chat_session_order` of
/// those keys alone went with it).
const sessionOrdered = (sql: string | undefined): boolean => sql !== undefined && /\(\s*station\s*,\s*session\s*,\s*archived\s*,\s*ord\s*,\s*id\s*,/.test(sql);

/// The columns of a chat's record that only this core can say (`state`, `watched`: through Derive) or that SQLite
/// makes of its JSON (CHAT_COLUMNS), each row marked with the derivation it was made by (`made`, CHAT_MADE), and the
/// chats each session takes part in (`chat_agent`). This core's writer puts them with every record (account.ts
/// #putChatRow). An older core's write puts its own columns only, `made` left NULL; and every core opens its database
/// alone (locking_mode EXCLUSIVE, every host), so what an older core wrote is all there before this one reads anything:
/// at every open the rows whose `made` is not CHAT_MADE are derived again, SQLite making its columns itself (no JSON
/// crosses to the core for them), the core reading only those rows' agents for `state` and `watched` (present.rowState
/// and present.watches read no more). Whether there are any is asked of
/// the index on `made` alone. `chat_agent` is kept by triggers (SQL says all of it), made again whole where a trigger
/// was missing or not this core's. Made where missing at every open, as `said`.
///
/// What costs as `chat` holds rows waits where `later` is given (`AccountDb` gives it): an index missing of a table not
/// empty, and `chat_agent` and `chat_tag` made again whole, each named in `later` and made after the first views
/// (`ensureChatLater`), so that a schema that changed costs a cold start none of it. Without `later` all is made now.
export function ensureChatColumns(
  sql: Sql,
  derive: (agents: unknown) => { state: string | null; watched: boolean; waiting?: boolean },
  snapshot?: SchemaSnapshot,
  later?: string[],
  chatMadeMeta?: string | null,
): ChatColumnsMade {
  const unmade = CHAT_UNMADE_PRED;
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const listedSql = snap.indexes.get("chat_listed");
  const groupSql = snap.indexes.get("chat_group");
  const recentSql = snap.indexes.get("chat_recent");
  const archiveSql = snap.indexes.get("chat_archive");
  const unmadeSql = snap.indexes.get("chat_unmade");
  const sessionSql = snap.indexes.get("chat_session");
  const marksSql = snap.indexes.get("chat_marks");
  const requiredIndexes = ["chat_named_id", "chat_project", "chat_project_active", "chat_mine", "chat_visible", "chat_group", "chat_unread", "chat_watched", "chat_hidden", "chat_archived_at", "chat_station_archive", "chat_station_archive_project", "chat_marks", "chat_client", "chat_origin_thread", "chat_agent_row", "chat_tag_window", "chat_tag_active", "chat_tag_unread", "chat_tag_station", "chat_tag_row", "chat_tag_archive"];
  const legacyIndexes = ["chat_made", "chat_marked", "chat_running", "chat_desk"];
  const triggers = chatTriggers();
  const unmadeOk = unmadeSql !== undefined && spaced(unmadeSql).endsWith(`WHERE ${CHAT_UNMADE_PRED}`);
  const readChatMade = (): string | null => {
    if (chatMadeMeta !== undefined) return chatMadeMeta;
    const rows = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [CHAT_MADE_KEY]);
    return rows.length > 0 ? String(rows[0]![0]) : null;
  };
  if (
    snap.tables.has("chat_counts") &&
    snap.tables.has("chat_agent") &&
    snap.tables.has("chat_tag") &&
    listedSql !== undefined &&
    /\bled\b/.test(listedSql) &&
    /\bproject\b/.test(listedSql) &&
    /\bunread\b/.test(listedSql) &&
    !/\(station,\s*archived,\s*project\b/.test(listedSql) &&
    groupSql !== undefined &&
    /\bwaiting\b/.test(groupSql) &&
    /\bpinned_at\b/.test(groupSql) &&
    recentSql !== undefined &&
    /WHERE archived = 0/.test(recentSql) &&
    archiveSql !== undefined &&
    /\bstation\b/.test(archiveSql) &&
    unmadeOk &&
    covers(sessionSql, SESSION_COVERS) &&
    sessionOrdered(sessionSql) &&
    covers(snap.indexes.get("chat_thread"), THREAD_COVERS) &&
    marksSql !== undefined &&
    /\bled\b/.test(marksSql) &&
    requiredIndexes.every((name) => snap.indexes.has(name)) &&
    legacyIndexes.every((name) => !snap.indexes.has(name)) &&
    triggers.every(([name, statement]) => {
      const was = snap.triggers.get(name);
      return was !== undefined && spaced(was) === spaced(statement);
    })
  ) {
    const has = new Set(sql.all("PRAGMA table_info(chat)").map((r) => String(r[1])));
    const tagCols = new Set(sql.all("PRAGMA table_info(chat_tag)").map((r) => String(r[1])));
    const chatColsOk = ["state", "watched", "waiting", "made", ...CHAT_COLUMNS.map(([c]) => c)].every((c) => has.has(c));
    const tagArchiveSql = snap.indexes.get("chat_tag_archive");
    if (
      chatColsOk &&
      tagCols.has("unread") &&
      tagCols.has("archived_at") &&
      tagCols.has("archived_mark") &&
      tagArchiveSql !== undefined &&
      /\barchived_mark\b/.test(tagArchiveSql) &&
      readChatMade() === String(CHAT_MADE) &&
      sql.all(`SELECT 1 FROM chat WHERE ${unmade} LIMIT 1`).length === 0
    ) {
      return { rows: 0, read: 0, bytes: 0 };
    }
  }
  return schemaStep(sql, () => {
    const has = new Set(sql.all("PRAGMA table_info(chat)").map((r) => String(r[1])));
    for (const column of ["state", "watched", "waiting", "made", ...CHAT_COLUMNS.map(([c]) => c)]) if (!has.has(column)) sql.exec(`ALTER TABLE chat ADD COLUMN ${column}`);
    // The indexes the declared reads are found by (chat-reads.ts; chat-plans.test.ts holds each read's plan to its
    // bound): `chat_listed` the window's counts and the chats at work, of it alone; `chat_marks` the marked rows, of it
    // alone (in the place of `chat_marked`, which held their stations only; `chat_running` and `chat_desk`, which no read
    // reads any more, go: each cost every write); `chat_client` a chat by the key it was
    // asked for here by; `chat_archive` the archive's newest in its order, across stations; `chat_archived_at` the
    // archive's counts, of it alone. Partial, each holds only the rows its reads are of; one read of an index alone has
    // every column its statement names in it, those of the index's own WHERE too (SQLite takes it as covering only so),
    // and is searched by more terms than `chat_ord` (`chat_archived_at`'s `archived_mark`: else the device's SQLite
    // took `chat_ord`, and the table's rows).
    // (`chat_listed` from before `led`, `project` or `unread` was among its columns, or where `project` preceded `state`: made again with `state` prefix intact)
    const outdated = new Set<string>();
    const listedWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_listed'");
    if (listedWas.length > 0 && (!/\bled\b/.test(String(listedWas[0]![0])) || !/\bproject\b/.test(String(listedWas[0]![0])) || !/\bunread\b/.test(String(listedWas[0]![0])) || /\(station,\s*archived,\s*project\b/.test(String(listedWas[0]![0])))) {
      outdated.add("chat_listed");
    }
    const groupWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_group'");
    if (groupWas.length > 0 && (!/\bwaiting\b/.test(String(groupWas[0]![0])) || !/\bpinned_at\b/.test(String(groupWas[0]![0])))) {
      outdated.add("chat_group");
    }
    const tagCols = new Set(sql.all("PRAGMA table_info(chat_tag)").map((r) => String(r[1])));
    let tagTableAltered = false;
    if (tagCols.size > 0) {
      if (!tagCols.has("unread")) {
        sql.exec("ALTER TABLE chat_tag ADD COLUMN unread INTEGER");
        tagTableAltered = true;
      }
      if (!tagCols.has("archived_at")) {
        sql.exec("ALTER TABLE chat_tag ADD COLUMN archived_at INTEGER");
        tagTableAltered = true;
      }
      if (!tagCols.has("archived_mark")) {
        sql.exec("ALTER TABLE chat_tag ADD COLUMN archived_mark INTEGER NOT NULL DEFAULT 0");
        tagTableAltered = true;
      }
      const tagArchiveWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_tag_archive'");
      if (tagArchiveWas.length > 0 && !/\barchived_mark\b/.test(String(tagArchiveWas[0]![0]))) outdated.add("chat_tag_archive");
    }
    // (`chat_recent`, the window's walk, as the first schema made it: of every row, archived too, and no column the
    // window filters by, so each row it walked past (another station's, one an agent leads, not the viewer's) read the
    // table's page, its JSON inline, 168 ms of a list made on a phone, 2026-11-18. Made again partial and covering)
    const recentWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_recent'");
    if (recentWas.length > 0 && !/WHERE archived = 0/.test(String(recentWas[0]![0]))) outdated.add("chat_recent");
    // (`chat_archive`, the archive's walk, as it was made before: of its order alone, so each archived row it walked
    // (another station's, one read apart, a tie of its order) read the table's page, its JSON inline: 248 ms of the
    // archive's place on a phone, 2026-11-19. Made again partial and covering)
    const archiveWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_archive'");
    if (archiveWas.length > 0 && !/\bstation\b/.test(String(archiveWas[0]![0]))) outdated.add("chat_archive");
    // (`chat_unmade`, a version-independent partial index `WHERE made IS NULL` (P3): used solely for derive maintenance,
    // never for interactive/view reads. Upgrading from the legacy version-bound predicate drops the old index and clears
    // `chat_made` synchronously once so cold open uses the PK cursor without repeated cursor resets on subsequent opens;
    // rebuilding the new index still defers to `later` on non-empty tables.)
    const unmadeWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_unmade'");
    const unmadeOld = unmadeWas.length > 0 && !spaced(String(unmadeWas[0]![0])).endsWith(`WHERE ${CHAT_UNMADE_PRED}`);
    if (unmadeOld) {
      sql.exec("DROP INDEX chat_unmade");
      sql.run("DELETE FROM meta WHERE key = ?", [CHAT_MADE_KEY]);
    }
    sql.exec("DROP INDEX IF EXISTS chat_made");
    // (`chat_session` as the first schema made it, of (station, session) alone, and the primary key, of (station,
    // archived, id) alone: a link's chat found by either (chat-reads.ts `named`, `namedMany`) read the table's row for
    // its title, at the end of a row whose JSON goes on in overflow pages: 52–113 ms of a chat that leads hundreds opened
    // on a phone, 2026-11-29. Made again covering what those reads name, and `chat_named_id` beside the primary key;
    // `chat_thread` made again covering what reads by a thread name, so that they are not walked of `chat_named_id`)
    const sessionWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_session'");
    // (and as it was made before it kept them in their order, `id` before `ord`: made again so ordered)
    if (sessionWas.length > 0 && (!covers(String(sessionWas[0]![0]), SESSION_COVERS) || !sessionOrdered(String(sessionWas[0]![0])))) outdated.add("chat_session");
    const threadWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_thread'");
    if (threadWas.length > 0 && !covers(String(threadWas[0]![0]), THREAD_COVERS)) outdated.add("chat_thread");
    // (`chat_marks` from before `coalesce(led, 0) = 0` excluded agent-led sub-chats: made again partial without them)
    const marksWas = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_marks'");
    if (marksWas.length > 0 && !/\bled\b/.test(String(marksWas[0]![0]))) outdated.add("chat_marks");
    sql.exec("DROP INDEX IF EXISTS chat_running; DROP INDEX IF EXISTS chat_desk");
    sql.exec(CHAT_TABLES);
    const countsOld = snap.tables.has("chat_counts") && !/\bactive\b/.test(snap.tables.get("chat_counts") ?? "");
    if (countsOld) sql.exec("DROP TABLE chat_counts");
    sql.exec(countsTable);
    // (each index missing or outdated is replaced now where its table is empty or nothing is to wait (`later` not
    // given); else kept on disk and named in `later` so queries never suffer a zero-index gap before maintenance swaps
    // it atomically (`ensureChatLater` inside `ctx.within`), while `asBuilt` strips `INDEXED BY` until rebuilt.)
    const madeIndexes = new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('chat', 'chat_agent', 'chat_tag')").map((r) => String(r[0])));
    const emptyOf = new Map<string, boolean>();
    const isEmpty = (table: string): boolean => {
      let empty = emptyOf.get(table);
      if (empty === undefined) emptyOf.set(table, (empty = sql.all(`SELECT 1 FROM ${table} LIMIT 1`).length === 0));
      return empty;
    };
    for (const [name, table, statement] of chatIndexes()) {
      if (madeIndexes.has(name) && !outdated.has(name)) continue;
      if (later === undefined || isEmpty(table)) {
        if (outdated.has(name)) sql.exec(`DROP INDEX ${name}`);
        sql.exec(statement);
      } else {
        later.push(name);
      }
    }
    if (!later?.includes("chat_marks")) sql.exec("DROP INDEX IF EXISTS chat_marked");
    const had = new Map(sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'chat'").map((r) => [String(r[0]), String(r[1])]));
    let remade = tagTableAltered;
    let countsChanged = !snap.tables.has("chat_counts") || countsOld;
    for (const [name, statement] of chatTriggers()) {
      const was = had.get(name);
      if (was !== undefined && spaced(was) === spaced(statement)) continue;
      if (was !== undefined) sql.exec(`DROP TRIGGER ${name}`);
      sql.exec(statement);
      if (name.startsWith("chat_counts_") || name === "chat_made_set") countsChanged = true;
      // Adding the counts to chat_made_set leaves the existing tag and agent rows valid.
      // (`chat_tag_set` as it was before writing only what moved keeps the same rows: no `chat_tag` made again)
      const sameRows = name === "chat_tag_set" && was !== undefined && spaced(was) === spaced(statement.replace(chatTagsMoved, oldChatTagSetBody));
      if (!name.startsWith("chat_counts_") && !sameRows && (name !== "chat_made_set" || !was || spaced(was) !== spaced(statement.replace(madeStart, oldMadeStart)))) remade = true;
    }
    const out: ChatColumnsMade = { rows: 0, read: 0, bytes: 0 };
    const chatEmpty = isEmpty("chat");
    const madeVal = unmadeOld ? null : readChatMade();
    if (chatEmpty) {
      if (madeVal !== String(CHAT_MADE)) sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_MADE_KEY, String(CHAT_MADE)]);
    } else if (later === undefined) {
      while (deriveChatStep(sql, derive, 256, out)) {
        // Synchronous open (tests): finish all pages in this transaction.
      }
    } else {
      // Cold open: derive at most one page (O(1)) before first views and defer the rest to `chat.derive`.
      const unmadeDeferred = later.includes("chat_unmade");
      if (madeVal !== String(CHAT_MADE)) {
        if (deriveChatStep(sql, derive, 256, out)) later.push(CHAT_DERIVE);
      } else if (unmadeDeferred) {
        later.push(CHAT_DERIVE);
      } else if (sql.all(`SELECT 1 FROM chat WHERE ${unmade} LIMIT 1`).length > 0) {
        if (deriveChatStep(sql, derive, 256, out)) later.push(CHAT_DERIVE);
      }
    }
    // With recursive_triggers off a legacy REPLACE skips the old row's DELETE trigger.
    // Reuse the derive probe and rebuild after chat.derive, even if all rows fit on the first page.
    if (!chatEmpty && (countsChanged || out.rows > 0 || later?.includes(CHAT_DERIVE))) {
      if (later === undefined) rebuildChatCounts(sql);
      else {
        sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [CHAT_COUNTS_REMAKE]);
        later.push(CHAT_COUNTS_REMAKE);
      }
    }
    // Persist the tag/agent rebuild across interruptions as well.
    if (remade) {
      if (later === undefined || isEmpty("chat")) remakeChatTags(sql);
      else {
        sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [CHAT_REMAKE]);
        later.push(CHAT_REMAKE);
      }
    }
    return out;
  });
}

/// Run in a single maintenance step. An interruption rolls all three statements back.
export function rebuildChatCounts(sql: Sql): void {
  sql.exec("DELETE FROM chat_counts");
  sql.exec(refillCounts);
  sql.run("DELETE FROM meta WHERE key = ?", [CHAT_COUNTS_REMAKE]);
}

/// The `meta` key marking `chat_agent` and `chat_tag` to be made again whole (ensureChatColumns), and its name in
/// `later`: written in the transaction that made a trigger or `chat_tag` again, deleted in the one that made them.
export const CHAT_REMAKE = "chat_tag_rebuild";

/// `chat_agent` and `chat_tag`, made where missing at every open (ensureChatColumns).
const CHAT_TABLES = `
      CREATE TABLE IF NOT EXISTS chat_agent (station TEXT NOT NULL, session TEXT NOT NULL, archived INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (station, session, archived, id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS chat_tag (
        tag TEXT NOT NULL, pinned_at INTEGER, last_active INTEGER NOT NULL DEFAULT 0,
        station TEXT NOT NULL, ord REAL NOT NULL DEFAULT 0, id TEXT NOT NULL, archived INTEGER NOT NULL,
        mine INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, led INTEGER NOT NULL DEFAULT 0, watched INTEGER NOT NULL DEFAULT 0,
        thread INTEGER, session TEXT, project TEXT, state TEXT, tone TEXT, asks INTEGER NOT NULL DEFAULT 0, unread INTEGER,
        archived_at INTEGER, archived_mark INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tag, archived, station, id)
      ) WITHOUT ROWID;
    `;

/// The indexes ensureChatColumns makes, by name, of their table, in the order made: those of `chat` the lists read
/// first (a deferred one is made in this order, after the first views).
function chatIndexes(): readonly (readonly [string, string, string])[] {
  return [
    ["chat_recent", "chat", "CREATE INDEX IF NOT EXISTS chat_recent ON chat (archived, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session) WHERE archived = 0"],
    ["chat_project", "chat", "CREATE INDEX IF NOT EXISTS chat_project ON chat (archived, project, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session) WHERE archived = 0"],
    ["chat_project_active", "chat", "CREATE INDEX IF NOT EXISTS chat_project_active ON chat (archived, coalesce(project, ''), pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session, unread, state, asks) WHERE archived = 0 AND coalesce(led, 0) = 0 AND (pinned_at IS NOT NULL OR state IS NOT NULL OR coalesce(asks, 0) = 1)"],
    ["chat_mine", "chat", "CREATE INDEX IF NOT EXISTS chat_mine ON chat (archived, mine, pinned_at DESC, last_active DESC, station, ord, id, hidden, led, watched, thread, session, project, state) WHERE archived = 0 AND mine = 1 AND coalesce(led, 0) = 0"],
    ["chat_group", "chat", "CREATE INDEX IF NOT EXISTS chat_group ON chat (station, archived, project, last_active DESC, mine, hidden, watched, state, running, waiting, tone, asks, unread, thread, session, led, pinned_at) WHERE archived = 0 AND coalesce(led, 0) = 0"],
    ["chat_visible", "chat", "CREATE INDEX IF NOT EXISTS chat_visible ON chat (station, (mine = 1), pinned_at DESC, last_active DESC, ord, id, archived, mine, hidden, led, thread, session) WHERE archived = 0 AND coalesce(led, 0) = 0 AND coalesce(hidden, 0) = 0"],
    ["chat_unread", "chat", "CREATE INDEX IF NOT EXISTS chat_unread ON chat (archived, unread, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session, project) WHERE archived = 0 AND unread = 1"],
    ["chat_watched", "chat", "CREATE INDEX IF NOT EXISTS chat_watched ON chat (archived, watched, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, thread, session, project, state) WHERE archived = 0 AND watched = 1"],
    ["chat_hidden", "chat", "CREATE INDEX IF NOT EXISTS chat_hidden ON chat (archived, hidden, pinned_at DESC, last_active DESC, station, ord, id, mine, led, watched, thread, session, project, state) WHERE archived = 0 AND hidden = 1"],
    ["chat_unmade", "chat", `CREATE INDEX IF NOT EXISTS chat_unmade ON chat (made) WHERE ${CHAT_UNMADE_PRED}`],
    ["chat_archived_at", "chat", "CREATE INDEX IF NOT EXISTS chat_archived_at ON chat (station, archived, archived_mark, archived_at DESC, thread, session) WHERE archived_mark = 1"],
    ["chat_archive", "chat", "CREATE INDEX IF NOT EXISTS chat_archive ON chat (archived, archived_mark, coalesce(archived_at, 0) DESC, station, ord, id, thread, session) WHERE archived = 1 AND archived_mark = 1"],
    ["chat_station_archive", "chat", "CREATE INDEX IF NOT EXISTS chat_station_archive ON chat (station, archived, archived_mark, coalesce(archived_at, 0) DESC, ord, id) WHERE archived = 1 AND archived_mark = 1"],
    ["chat_station_archive_project", "chat", "CREATE INDEX IF NOT EXISTS chat_station_archive_project ON chat (station, archived, archived_mark, coalesce(project, ''), coalesce(archived_at, 0) DESC, ord, id, thread, session, project) WHERE archived = 1 AND archived_mark = 1"],
    ["chat_listed", "chat", "CREATE INDEX IF NOT EXISTS chat_listed ON chat (station, archived, state, mine, hidden, led, watched, last_active, thread, session, id, project, pinned_at, tone, asks, unread) WHERE archived = 0"],
    ["chat_marks", "chat", "CREATE INDEX IF NOT EXISTS chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND coalesce(led, 0) = 0 AND (tone IS NOT NULL OR asks = 1)"],
    ["chat_origin_thread", "chat", "CREATE INDEX IF NOT EXISTS chat_origin_thread ON chat (station, origin_thread, archived, ord, id, thread) WHERE thread IS NULL AND origin_thread IS NOT NULL"],
    ["chat_session", "chat", "CREATE INDEX IF NOT EXISTS chat_session ON chat (station, session, archived, ord, id, title, thread, mine, archived_mark)"],
    ["chat_named_id", "chat", "CREATE INDEX IF NOT EXISTS chat_named_id ON chat (station, archived, id, ord, title, thread, mine, archived_mark)"],
    ["chat_thread", "chat", "CREATE INDEX IF NOT EXISTS chat_thread ON chat (station, thread, archived, ord, id) WHERE thread IS NOT NULL"],
    ["chat_client", "chat", "CREATE INDEX IF NOT EXISTS chat_client ON chat (station, client_key) WHERE client_key IS NOT NULL"],
    ["chat_agent_row", "chat_agent", "CREATE INDEX IF NOT EXISTS chat_agent_row ON chat_agent (station, archived, id)"],
    ["chat_tag_window", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_window ON chat_tag (archived, tag, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session, project) WHERE archived = 0"],
    ["chat_tag_active", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_active ON chat_tag (archived, tag, coalesce(project, ''), pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session, unread, state, asks) WHERE archived = 0 AND coalesce(led, 0) = 0 AND (pinned_at IS NOT NULL OR state IS NOT NULL OR coalesce(asks, 0) = 1)"],
    ["chat_tag_unread", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_unread ON chat_tag (archived, unread, tag, pinned_at DESC, last_active DESC, station, ord, id, mine, hidden, led, watched, thread, session, project) WHERE archived = 0 AND unread = 1"],
    ["chat_tag_station", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_station ON chat_tag (station, archived, tag, hidden, led, mine, watched, thread, session, project, state, pinned_at, last_active, tone, asks, unread) WHERE archived = 0"],
    ["chat_tag_row", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_row ON chat_tag (station, archived, id)"],
    ["chat_tag_archive", "chat_tag", "CREATE INDEX IF NOT EXISTS chat_tag_archive ON chat_tag (station, archived, archived_mark, tag, coalesce(archived_at, 0) DESC, ord, id, project, thread, session) WHERE archived = 1"],
  ];
}

/// `chat_agent` and `chat_tag` made again whole of `chat` (SQL says all of it), in the transaction under way.
function remakeChatTags(sql: Sql): void {
  sql.exec("DELETE FROM chat_agent");
  sql.exec(`INSERT OR IGNORE INTO chat_agent (station, session, archived, id)
        SELECT c.station, json_extract(a.value, '$.key'), c.archived, c.id
        FROM chat AS c, json_each(CASE json_type(c.json, '$.agents') WHEN 'array' THEN c.json ELSE '{"agents":[]}' END, '$.agents') AS a
        WHERE json_type(CASE a.type WHEN 'object' THEN a.value ELSE '{}' END, '$.key') = 'text'`);
  sql.exec("DELETE FROM chat_tag");
  sql.exec(`INSERT OR REPLACE INTO chat_tag (tag, pinned_at, last_active, station, ord, id, archived, mine, hidden, led, watched, thread, session, project, state, tone, asks, unread, archived_at, archived_mark)
        SELECT DISTINCT t.value, c.pinned_at, c.last_active, c.station, c.ord, c.id, c.archived, c.mine,
          coalesce(c.hidden, 0), coalesce(c.led, 0), coalesce(c.watched, 0),
          c.thread, c.session, c.project, c.state, c.tone, coalesce(c.asks, 0), c.unread,
          c.archived_at, coalesce(c.archived_mark, 0)
        FROM chat AS c, json_each(CASE json_type(c.json, '$.tags') WHEN 'array' THEN c.json ELSE '{"tags":[]}' END, '$.tags') AS t
        WHERE t.type = 'text' AND t.value <> ''`);
}

/// What ensureChatColumns left to `later`, one index of `chatIndexes` made, in a step of the caller's own
/// (maintenance.ts: account.ts `#indexStep`).
export function ensureChatLater(sql: Sql, name: string): void {
  const index = chatIndexes().find(([n]) => n === name);
  if (index === undefined) return;
  sql.exec(`DROP INDEX IF EXISTS ${name}`);
  sql.exec(index[2]);
  if (name === "chat_session") sql.exec("DROP INDEX IF EXISTS chat_session_order");
  else if (name === "chat_marks") sql.exec("DROP INDEX IF EXISTS chat_marked");
}

const CHAT_DERIVE_UPDATE = `UPDATE chat SET ${CHAT_COLUMNS.map(([c, of]) => `${c} = ${of("chat.json")}`).join(", ")}, state = ?, watched = ?, waiting = ?, made = ? WHERE rowid = ?`;

/// One paginated step of `chat.derive` (§11.1): writes both SQL-derived `CHAT_COLUMNS` and core-derived
/// `(state, watched, waiting, made)` in a single `UPDATE` per row. When `meta['chat_made']` already equals
/// `String(CHAT_MADE)`, drains `WHERE made IS NULL LIMIT ?` via `chat_unmade`; otherwise pages `chat` by primary key
/// `(station, archived, id)` using a JSON cursor stored in `meta['chat_made']` and stamps `String(CHAT_MADE)` on completion.
export function deriveChatStep(
  sql: Sql,
  derive: (agents: unknown) => { state: string | null; watched: boolean; waiting?: boolean },
  limit: number,
  out?: ChatColumnsMade,
): boolean {
  const n = Math.max(1, limit);
  const madeRow = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [CHAT_MADE_KEY]);
  const madeVal = madeRow.length > 0 ? String(madeRow[0]![0]) : null;
  if (madeVal === String(CHAT_MADE)) {
    const page = sql.all(`SELECT rowid, json_extract(json, '$.agents') FROM chat WHERE ${CHAT_UNMADE_PRED} LIMIT ?`, [n]);
    for (const [rowid, agents] of page) {
      if (out) {
        out.rows++;
        out.read++;
        out.bytes += typeof agents === "string" ? agents.length : 0;
      }
      const d = derive(typeof agents === "string" ? JSON.parse(agents) : agents);
      sql.run(CHAT_DERIVE_UPDATE, [d.state, d.watched ? 1 : 0, d.waiting ? 1 : 0, CHAT_MADE, rowid as number]);
    }
    return page.length === n;
  }
  let cursor: [string, number, string] | null = null;
  if (madeVal !== null && madeVal.startsWith("[")) {
    try {
      const parsed = JSON.parse(madeVal) as unknown;
      if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === "string" && typeof parsed[1] === "number" && typeof parsed[2] === "string") {
        cursor = [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      cursor = null;
    }
  }
  const page = cursor === null
    ? sql.all("SELECT rowid, station, archived, id, made, json_extract(json, '$.agents') FROM chat WHERE station >= '' ORDER BY station, archived, id LIMIT ?", [n])
    : sql.all(
        "SELECT rowid, station, archived, id, made, json_extract(json, '$.agents') FROM chat WHERE (station, archived, id) > (?, ?, ?) ORDER BY station, archived, id LIMIT ?",
        [cursor[0], cursor[1], cursor[2], n],
      );
  for (const [rowid, , , , made, agents] of page) {
    if (made === CHAT_MADE || made === CHAT_MADE_ALT) continue;
    if (out) {
      out.rows++;
      out.read++;
      out.bytes += typeof agents === "string" ? agents.length : 0;
    }
    const d = derive(typeof agents === "string" ? JSON.parse(agents) : agents);
    sql.run(CHAT_DERIVE_UPDATE, [d.state, d.watched ? 1 : 0, d.waiting ? 1 : 0, CHAT_MADE, rowid as number]);
  }
  if (page.length < n) {
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_MADE_KEY, String(CHAT_MADE)]);
    return false;
  }
  const last = page[page.length - 1]!;
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_MADE_KEY, JSON.stringify([String(last[1]), Number(last[2]), String(last[3])])]);
  return true;
}

const REMAKE_SQL = (TASKS_JSON as { remake: { first: readonly string[]; mid: readonly string[]; last: readonly string[] } }).remake;

/// `chat_agent` and `chat_tag` reconciled one bounded page of `chat` at a time (§11.2, §11.5), using the shared
/// first/mid/last SQL from `maintenance.json` and cursor `[station, archived, id]` in `meta['chat_tag_rebuild']`.
/// Returns `true` while more pages remain, `false` once finished (deleting the `meta` key).
export function remakeChatTagsStep(sql: Sql, limit: number): boolean {
  const n = Math.max(1, limit);
  const row = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [CHAT_REMAKE]);
  if (row.length === 0) return false;
  const raw = String(row[0]![0]);
  let cursor: [string, number, string] | null = null;
  if (raw !== "1" && raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === "string" && typeof parsed[1] === "number" && typeof parsed[2] === "string") {
        cursor = [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      cursor = null;
    }
  }
  if (cursor === null) {
    const page = sql.all("SELECT station, archived, id FROM chat WHERE station >= '' ORDER BY station, archived, id LIMIT ?", [n]);
    if (page.length < n) {
      remakeChatTags(sql);
      sql.run("DELETE FROM meta WHERE key = ?", [CHAT_REMAKE]);
      return false;
    }
    const last = page[page.length - 1]!;
    const end: [string, number, string] = [String(last[0]), Number(last[1]), String(last[2])];
    for (const stmt of REMAKE_SQL.first) sql.run(stmt, end);
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_REMAKE, JSON.stringify(end)]);
    return true;
  }
  const page = sql.all(
    "SELECT station, archived, id FROM chat WHERE (station, archived, id) > (?, ?, ?) ORDER BY station, archived, id LIMIT ?",
    [cursor[0], cursor[1], cursor[2], n],
  );
  if (page.length < n) {
    for (const stmt of REMAKE_SQL.last) sql.run(stmt, cursor);
    sql.run("DELETE FROM meta WHERE key = ?", [CHAT_REMAKE]);
    return false;
  }
  const last = page[page.length - 1]!;
  const end: [string, number, string] = [String(last[0]), Number(last[1]), String(last[2])];
  const params = [cursor[0], cursor[1], cursor[2], end[0], end[1], end[2]];
  for (const stmt of REMAKE_SQL.mid) sql.run(stmt, params);
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [CHAT_REMAKE, JSON.stringify(end)]);
  return true;
}

/// `chat_agent` and `chat_tag` made again whole with the `meta` mark deleted (tests / synchronous callers).
export function remakeChatTagsMarked(sql: Sql): void {
  remakeChatTags(sql);
  sql.run("DELETE FROM meta WHERE key = ?", [CHAT_REMAKE]);
}

/// A statement as SQLite can run it while the indexes named in `unbuilt` are still to be made (`later`): `INDEXED BY`
/// one of them left out, so that it walks the table, slower, its answer the same.
export function asBuilt(statement: string, unbuilt: ReadonlySet<string> | undefined): string {
  if (unbuilt === undefined || unbuilt.size === 0 || !statement.includes("INDEXED BY")) return statement;
  return statement.replace(/\s+INDEXED BY (\w+)/g, (all, name: string) => (unbuilt.has(name) ? "" : all));
}

/// A thread's letters (what its agents and other chats' wrote each other), item by item: their own log beside its
/// entries (the station's GET /threads/:id/letters, numbered from 1 in it). Made where missing at every open, as `said`.
export function ensureLetters(sql: Sql, snapshot?: SchemaSnapshot): void {
  const has = snapshot ? snapshot.tables.has("letter") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'letter'").length > 0;
  if (has) return;
  sql.exec("CREATE TABLE IF NOT EXISTS letter (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID");
}

/// The numbers a log holds (a thread's entries and letters, a session's transcript), apart from its items: each item's
/// JSON, kilobytes, is kept in the row beside its number (WITHOUT ROWID), so a log's numbers, span or count read by the
/// primary key read every leaf page of it (a chat's letters four rows a page): a busy station's burst of letters read a
/// thousand pages of each chat it named to say whether the chat was behind (`event.letters` 2.7 s of a phone's
/// `chat.open`, `put.letter` 41 ms of it, 2026-12-04). These indexes hold the numbers alone (a page holds some 150
/// chats' worth), so those reads are of them only (`logs.ts` `logNumbers`, `logSpan`, `logCount`). Built synchronously
/// on open when a table is empty, and deferred to a one-time background step after first views (`Data.#ensureLogNumbers`)
/// for non-empty upgrading tables while queries fall back to each table's primary key.
export const LOG_NUMBERS: readonly (readonly [string, string])[] = [
  ["entry_n", "CREATE INDEX IF NOT EXISTS entry_n ON entry (station, thread, n)"],
  ["letter_n", "CREATE INDEX IF NOT EXISTS letter_n ON letter (station, thread, n)"],
  ["transcript_n", "CREATE INDEX IF NOT EXISTS transcript_n ON transcript (station, session, i)"],
];

const LOG_NUMBER_TABLES: Readonly<Record<string, string>> = {
  entry_n: "entry",
  letter_n: "letter",
  transcript_n: "transcript",
};

export function ensureLogNumbers(sql: Sql, snapshot?: SchemaSnapshot): void {
  const has = (name: string) => snapshot ? snapshot.indexes.has(name) : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [name]).length > 0;
  for (const [name, statement] of LOG_NUMBERS) if (!has(name)) sql.exec(statement);
}

/// On open, create missing `LOG_NUMBERS` indexes synchronously only for empty tables (< 1 ms); return missing index
/// names whose tables already hold rows so `Data.#ensureLogNumbers` builds them in the background after the first views
/// (queries fall back to each table's primary key until its covering index lands).
export function ensureLogNumbersOnOpen(sql: Sql, snapshot?: SchemaSnapshot): string[] {
  const has = (name: string) => snapshot ? snapshot.indexes.has(name) : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [name]).length > 0;
  const deferred: string[] = [];
  for (const [name, statement] of LOG_NUMBERS) {
    if (has(name)) continue;
    const table = LOG_NUMBER_TABLES[name]!;
    if (sql.all(`SELECT 1 FROM ${table} WHERE station >= '' LIMIT 1`).length === 0) {
      sql.exec(statement);
    } else {
      deferred.push(name);
    }
  }
  return deferred;
}

/// The threads of a station with something unread, by an index of their own (`sessions-threads.ts` `FIRST_FOUND`):
/// those few found without every listed thread of the station walked. Made on open where `thread` is empty, else
/// after the first views (`index:thread_unread`, `ensureLogNumberIndex`), FIRST read till then. Its statement is
/// pion/client-core store's history_reads.pion `THREAD_UNREAD`, byte for byte.
export const THREAD_UNREAD_NAME = "thread_unread";
export const THREAD_UNREAD = "CREATE INDEX IF NOT EXISTS thread_unread ON thread (station, id, listed, unread) WHERE listed = 1 AND unread > 0";

/// On open: `thread_unread` made now where `thread` is empty. Whether it is there (false: left to after the first views).
export function ensureThreadUnreadOnOpen(sql: Sql, snapshot?: SchemaSnapshot): boolean {
  if (threadUnreadMade(sql, snapshot)) return true;
  if (sql.all("SELECT 1 FROM thread WHERE station >= '' LIMIT 1").length > 0) return false;
  sql.exec(THREAD_UNREAD);
  return true;
}

/// Whether `thread_unread` is made.
export function threadUnreadMade(sql: Sql, snapshot?: SchemaSnapshot): boolean {
  return snapshot ? snapshot.indexes.has(THREAD_UNREAD_NAME) : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [THREAD_UNREAD_NAME]).length > 0;
}

/// Creates or upgrades one deferred large-table index by name (after the first views: account.ts `#indexStep`), in a
/// step of the caller's own where `inStep`.
export function ensureLogNumberIndex(sql: Sql, name: string, inStep = false): void {
  const entry = LOG_NUMBERS.find(([n]) => n === name);
  if (entry) {
    sql.exec(entry[1]);
    return;
  }
  if (name === "entry_edit") {
    if (!inStep) return ensureEntryEditIndex(sql);
    const was = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_edit'")[0]?.[0];
    if (typeof was === "string" && spaced(was) === spaced(ENTRY_EDIT_SQL)) return;
    if (typeof was === "string") sql.exec("DROP INDEX entry_edit");
    sql.exec(ENTRY_EDIT_INDEX);
  } else if (name === "entry_person") {
    if (!inStep) return ensureEntryPersonIndex(sql);
    const was = sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'entry_person'")[0]?.[0];
    if (typeof was === "string" && spaced(was) === spaced(ENTRY_PERSON_SQL)) return;
    if (typeof was === "string") sql.exec("DROP INDEX entry_person");
    sql.exec(ENTRY_PERSON_INDEX);
  } else if (name === "said_station_at") {
    sql.exec(SAID_STATION_AT_INDEX);
  } else if (name === "slack_said_at") {
    sql.exec(SLACK_SAID_AT_INDEX);
  } else if (name === THREAD_UNREAD_NAME) {
    sql.exec(THREAD_UNREAD);
  } else if (name === "slack_said_user") {
    sql.exec(SLACK_SAID_USER_INDEX);
  }
}

/// Where a station said a chat of its went (`moved`: station/src/replica/handover.ts, its `409 moved`, `GET /moved`,
/// `chat-moved`): by the station it left (`station`, its address) and the chat's session, the station it is on now (its
/// address), its thread on the one it left (`thread`) and there (`there`); `came`, said by the one it went to (its row's
/// `from`, account.ts `#came`), not by the one it left. A chat that came back has no row. Made where missing at every
/// open, as `said`.
export function ensureMoved(sql: Sql, snapshot?: SchemaSnapshot): void {
  const has = snapshot ? snapshot.tables.has("moved") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'moved'").length > 0;
  if (has) return;
  sql.exec("CREATE TABLE IF NOT EXISTS moved (station TEXT NOT NULL, session TEXT NOT NULL, there_station TEXT NOT NULL, thread INTEGER, there INTEGER, at INTEGER, came INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session)) WITHOUT ROWID");
}

/// Minimal per-station sidecar for `POST /changed/shared`: only row digest and re-projection inputs (no raw shared row,
/// no `mineOf`, no `answeredBy`), per-station viewer identity/language/build metadata (`shared_meta`), and keyed viewer
/// marks (`shared_mark`) so cold-start mark diffs re-project only changed rows by index. Made where missing at every
/// open, as `said` and `moved`.
export function ensureSyncTag(sql: Sql, snapshot?: SchemaSnapshot): void {
  const hasTable = snapshot ? snapshot.tables.has("sync_tag") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_tag'").length > 0;
  const hasTriggers = snapshot
    ? snapshot.triggers.has("sync_tag_usage_put") && snapshot.triggers.has("sync_tag_usage_set") && snapshot.triggers.has("sync_tag_usage_drop")
    : sql.all("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('sync_tag_usage_put', 'sync_tag_usage_set', 'sync_tag_usage_drop')").length === 3;
  if (hasTable && hasTriggers) return;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS sync_tag (station TEXT NOT NULL, kind TEXT NOT NULL, etag TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (station, kind)) WITHOUT ROWID;" +
    "CREATE TRIGGER IF NOT EXISTS sync_tag_usage_put AFTER INSERT ON station WHEN new.kind = 'usage' BEGIN DELETE FROM sync_tag WHERE station = new.address AND kind = 'usage'; END;" +
    "CREATE TRIGGER IF NOT EXISTS sync_tag_usage_set AFTER UPDATE OF json ON station WHEN new.kind = 'usage' AND old.json IS NOT new.json BEGIN DELETE FROM sync_tag WHERE station = new.address AND kind = 'usage'; END;" +
    "CREATE TRIGGER IF NOT EXISTS sync_tag_usage_drop AFTER DELETE ON station WHEN old.kind = 'usage' BEGIN DELETE FROM sync_tag WHERE station = old.address AND kind = 'usage'; END;",
  );
}

// Keep the body out of the primary key index. A legacy writer must retire the daily answer, even after a downgrade.
export function ensureUsageBlocks(sql: Sql, snapshot: SchemaSnapshot): void {
  if (snapshot.tables.has("usage_block") && snapshot.triggers.has("usage_index_drop") && snapshot.indexes.has("station_usage_days_kind_address")) return;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS usage_block (address TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (address, scope, digest));" +
    "CREATE TRIGGER IF NOT EXISTS usage_index_drop AFTER DELETE ON station WHEN old.kind = 'usage_index' BEGIN DELETE FROM usage_block WHERE address = old.address; END;" +
    "CREATE INDEX IF NOT EXISTS station_usage_days_kind_address ON station (kind, address) WHERE kind IN ('usage_index', 'usage_summary');",
  );
}

/// Dedicated compact profile pace snapshot table, created during open when absent (snapshot fast-path runs zero DDL on
/// steady-state cold opens). Mirrors `pion/client-core/packages/store/src/profile_pace.pion` `sql_ensure_profile_pace`.
export function ensureProfilePace(sql: Sql, snapshot?: SchemaSnapshot): void {
  if (snapshot && snapshot.tables.has("profile_pace") && snapshot.triggers.has("profile_pace_drop")) return;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS profile_pace (address TEXT PRIMARY KEY, etag TEXT NOT NULL, rev TEXT NOT NULL, from_hour INTEGER NOT NULL, max_hour INTEGER NOT NULL, max_quarter INTEGER NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL);" +
    "CREATE TRIGGER IF NOT EXISTS profile_pace_drop AFTER DELETE ON station WHEN old.kind = 'overview' BEGIN DELETE FROM profile_pace WHERE address = old.address; END;",
  );
}

export function ensureSharedSidecar(sql: Sql, snapshot?: SchemaSnapshot): void {
  ensureSyncTag(sql, snapshot);
  const snap = snapshot ?? readSchemaSnapshot(sql);
  if (snap.tables.has("shared_sidecar") && snap.tables.has("shared_mark") && snap.tables.has("shared_meta")) return;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS shared_sidecar (
      station TEXT NOT NULL,
      id TEXT NOT NULL,
      digest TEXT NOT NULL,
      said TEXT,
      named TEXT,
      quoted_only INTEGER NOT NULL DEFAULT 0,
      local_admin INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (station, id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS shared_mark (
      station TEXT NOT NULL,
      kind TEXT NOT NULL,
      k TEXT NOT NULL,
      v TEXT NOT NULL,
      PRIMARY KEY (station, kind, k)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS shared_meta (
      station TEXT PRIMARY KEY,
      me TEXT NOT NULL,
      selves TEXT NOT NULL,
      lang TEXT NOT NULL,
      hidden_known INTEGER NOT NULL DEFAULT 0,
      muted_known INTEGER NOT NULL DEFAULT 0,
      no_route_build TEXT
    ) WITHOUT ROWID;
  `);
}

/// What is kept of each log (a thread's entries, `entry`; an agent's transcript, `transcript`) as the device holds
/// within its room (data.ts TRANSCRIPTS_KEPT_DESKTOP, TRANSCRIPTS_KEPT_PHONE): when its chat was last opened here, and whether its items were let go for room.
/// Made where missing at every open, as `said`.
export function ensureKept(sql: Sql, snapshot?: SchemaSnapshot): void {
  const has = snapshot ? snapshot.tables.has("log_use") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'log_use'").length > 0;
  if (has) return;
  sql.exec("CREATE TABLE IF NOT EXISTS log_use (kind TEXT NOT NULL, station TEXT NOT NULL, id TEXT NOT NULL, opened INTEGER, evicted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, station, id))");
}

/// What each log keeps (a thread's entries, `entry`, by its thread; a session's transcript, `transcript`, by its
/// session), in characters of their JSON, as `sum(length(json))` of its rows says it: what the device's page of what it
/// keeps reads (account.ts cacheUsage), which summed every row of both, overflow pages and all, as the settings page
/// first opened (some hundreds of ms of a phone's, 2026-11-16). Kept by triggers on the two tables, whoever writes them
/// (an older core too): before a row is put in, what a row it replaces (INSERT OR REPLACE deletes it firing no delete
/// trigger) took goes; then what it takes comes; a row deleted takes what it took away. A log whose bytes come to 0
/// has no row. `log_bytes_done`: the stations (`''`: all) whose logs of a table were counted whole once
/// (account.ts countLogs), the only ones the triggers keep counting: a station's logs are counted before they are read,
/// as they first are, never as the database opens; what changes of one not counted yet is nothing of the counts. Made where missing at every open, as `said`; a trigger that is not
/// this core's (missing, or another's statement) made again and every count let go with it, to be counted anew.
export const LOG_TABLES = { entry: "thread", transcript: "session", entry_preview: "thread" } as const;
const logTriggers = (): [string, string][] =>
  (Object.entries(LOG_TABLES) as [string, string][]).flatMap(([table, key]) => {
    // (only where the station's logs of the table are counted: one not counted yet is counted whole as it is, so a
    // change before that is nothing of the counts, and a station whose rows all went before nothing counted it)
    const counted = (row: "new" | "old") => `EXISTS (SELECT 1 FROM log_bytes_done AS d WHERE d.tbl = '${table}' AND d.station IN ('', ${row}.station))`;
    const add = (row: "new" | "old", sign: "" | "-", from = "") =>
      `INSERT INTO log_bytes (tbl, station, id, bytes) SELECT '${table}', ${row}.station, ${row}.${key}, ${sign}length(${from === "" ? `${row}.json` : "w.json"}) ${from === "" ? "WHERE" : `${from} AND`} ${counted(row)}
          ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes;`;
    const gone = (row: "new" | "old") => `DELETE FROM log_bytes WHERE tbl = '${table}' AND station = ${row}.station AND id = ${row}.${key} AND bytes = 0;`;
    const n = key === "thread" ? "n" : "i";
    return [
      [`log_bytes_${table}_was`, `CREATE TRIGGER log_bytes_${table}_was BEFORE INSERT ON ${table}
      BEGIN
        ${add("new", "-", `FROM ${table} AS w WHERE w.station = new.station AND w.${key} = new.${key} AND w.${n} = new.${n}`)}
      END`],
      [`log_bytes_${table}_put`, `CREATE TRIGGER log_bytes_${table}_put AFTER INSERT ON ${table}
      BEGIN
        ${add("new", "")}
        ${gone("new")}
      END`],
      [`log_bytes_${table}_set`, `CREATE TRIGGER log_bytes_${table}_set AFTER UPDATE ON ${table}
      BEGIN
        ${add("old", "-")}
        ${gone("old")}
        ${add("new", "")}
        ${gone("new")}
      END`],
      [`log_bytes_${table}_drop`, `CREATE TRIGGER log_bytes_${table}_drop AFTER DELETE ON ${table}
      BEGIN
        ${add("old", "-")}
        ${gone("old")}
      END`],
    ];
  });

/// What `md_kept` keeps of each chat or agent it was read for (`of`), counted as the logs are: in `log_bytes` as
/// `tbl = 'md_kept'`, `id = of`, the sizes of its trees (`size`, characters of their JSON) summed, so the device's page
/// of what it keeps (kept-cache.ts `cacheUsage`) reads a row a chat or agent where it summed every tree, the trees whole
/// read with it (some 32 MB, more than a second of a phone's, 2026-12-11). Kept by triggers on `md_kept` as
/// `logTriggers` keep the logs, of the stations counted alone (`log_bytes_done`): a tree put in place of one under the
/// same key (INSERT OR REPLACE, which fires no delete trigger) takes away what that one took, whatever it was read for;
/// a change of what is counted (its `size`, its `of`) moves it; a tree let go takes away what it took. The trees of a
/// database from before are counted a part at a time with the logs (`countLogsStep`, `LOG_CURSOR_TABLES`), in the order
/// of `md_kept_of` (`of`, then `key`). Made with the logs' triggers where `md_kept` is there (`ensureLogBytes`), else
/// with `md_kept` (`ensureMdKeptBytes`).
export const MD_COUNTED = "md_kept";
export function mdKeptTriggers(): [string, string][] {
  const counted = (row: string) => `EXISTS (SELECT 1 FROM log_bytes_done AS d WHERE d.tbl = 'md_kept' AND d.station IN ('', ${row}.station))`;
  const add = (row: string, sign: "" | "-") =>
    `INSERT INTO log_bytes (tbl, station, id, bytes) SELECT 'md_kept', ${row}.station, ${row}.of, ${sign}${row}.size WHERE ${counted(row)}
          ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes;`;
  const gone = (row: string) => `DELETE FROM log_bytes WHERE tbl = 'md_kept' AND station = ${row}.station AND id = ${row}.of AND bytes = 0;`;
  return [
    ["log_bytes_md_kept_was", `CREATE TRIGGER log_bytes_md_kept_was BEFORE INSERT ON md_kept
      BEGIN
        INSERT INTO log_bytes (tbl, station, id, bytes) SELECT 'md_kept', w.station, w.of, -w.size FROM md_kept AS w WHERE w.station = new.station AND w.key = new.key AND ${counted("w")}
          ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes;
        DELETE FROM log_bytes WHERE tbl = 'md_kept' AND station = new.station AND bytes = 0 AND id IN (SELECT w.of FROM md_kept AS w WHERE w.station = new.station AND w.key = new.key);
      END`],
    ["log_bytes_md_kept_put", `CREATE TRIGGER log_bytes_md_kept_put AFTER INSERT ON md_kept
      BEGIN
        ${add("new", "")}
        ${gone("new")}
      END`],
    ["log_bytes_md_kept_set", `CREATE TRIGGER log_bytes_md_kept_set AFTER UPDATE OF station, key, of, size ON md_kept
      BEGIN
        ${add("old", "-")}
        ${gone("old")}
        ${add("new", "")}
        ${gone("new")}
      END`],
    ["log_bytes_md_kept_drop", `CREATE TRIGGER log_bytes_md_kept_drop AFTER DELETE ON md_kept
      BEGIN
        ${add("old", "-")}
        ${gone("old")}
      END`],
  ];
}

/// Each table counted in `log_bytes` (every one with a BEFORE INSERT trigger; `scripts/counted-writes.ts` and
/// `pion/client-core/scripts/check-structure.mjs` rule 11 read them here), the column its logs are kept by and the column
/// numbering its items within one: the order they are counted a part at a time in (kept-cache.ts `countLogsStep`), the
/// logs' primary key's, `md_kept`'s of its index `md_kept_of` (its trees by what they were read for, then by key).
export const LOG_CURSOR_TABLES: readonly (readonly [string, string, string])[] = [
  ["entry", "thread", "n"],
  ["transcript", "session", "i"],
  ["md_kept", "of", "key"],
  ["entry_preview", "thread", "n"],
];

/// What a row of a table counted in `log_bytes` takes: the logs' characters of their JSON, a tree's `size` (the same).
export const logSize = (table: string): string => (table === MD_COUNTED ? "size" : "length(json)");

/// The station whose logs of a table are being counted a part at a time, with the last row counted: no core takes it for
/// counted, `log_bytes_done` written only as the station is whole. Made with a station's first part.
export const LOG_COUNT_CURSOR = "CREATE TABLE IF NOT EXISTS pc_log_count (tbl TEXT NOT NULL PRIMARY KEY, station TEXT NOT NULL, k NOT NULL, n INTEGER NOT NULL) WITHOUT ROWID";

/// The triggers keeping a station's count while it is counted a part at a time: a row at or before the last counted,
/// put, changed or deleted, counted as `logTriggers` counts it of a station counted whole (never of one in
/// `log_bytes_done`, which those count), so nothing written between two steps is missed or counted twice. They stand
/// only while a station is counted in parts (`dropLogCountCursor`) and are none of those `ensureLogBytes` looks at.
/// Their text is pion/client-core store's transcript_room.pion `log_count_cursor_triggers`', byte for byte.
export function logCountCursorTriggers(table: string): [string, string][] {
  if (table === MD_COUNTED) return mdCountCursorTriggers();
  const [, key, num] = LOG_CURSOR_TABLES.find(([t]) => t === table)!;
  const within = (row: string) =>
    `EXISTS (SELECT 1 FROM pc_log_count AS c WHERE c.tbl = '${table}' AND c.station = ${row}.station AND (${row}.${key}, ${row}.${num}) <= (c.k, c.n)) AND NOT EXISTS (SELECT 1 FROM log_bytes_done AS d WHERE d.tbl = '${table}' AND d.station IN ('', ${row}.station))`;
  const add = (row: string, sign: string, from: string) =>
    `INSERT INTO log_bytes (tbl, station, id, bytes) SELECT '${table}', ${row}.station, ${row}.${key}, ${sign}length(${from === "" ? `${row}.json` : "w.json"}) ${from === "" ? "WHERE" : `${from} AND`} ${within(row)} ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes;`;
  const gone = (row: string) => `DELETE FROM log_bytes WHERE tbl = '${table}' AND station = ${row}.station AND id = ${row}.${key} AND bytes = 0;`;
  const name = `pc_log_count_${table}_`;
  return [
    [`${name}was`, `CREATE TRIGGER IF NOT EXISTS ${name}was BEFORE INSERT ON ${table} BEGIN ${add("new", "-", `FROM ${table} AS w WHERE w.station = new.station AND w.${key} = new.${key} AND w.${num} = new.${num}`)} END`],
    [`${name}put`, `CREATE TRIGGER IF NOT EXISTS ${name}put AFTER INSERT ON ${table} BEGIN ${add("new", "", "")} ${gone("new")} END`],
    [`${name}set`, `CREATE TRIGGER IF NOT EXISTS ${name}set AFTER UPDATE ON ${table} BEGIN ${add("old", "-", "")} ${gone("old")} ${add("new", "", "")} ${gone("new")} END`],
    [`${name}drop`, `CREATE TRIGGER IF NOT EXISTS ${name}drop AFTER DELETE ON ${table} BEGIN ${add("old", "-", "")} ${gone("old")} END`],
  ];
}

/// `logCountCursorTriggers` of `md_kept`: a tree at or before the last counted (by `of`, then `key`), as
/// `mdKeptTriggers` count it of a station counted whole; one put in place of another under its key takes away what that
/// one took, where that one was at or before the last counted.
function mdCountCursorTriggers(): [string, string][] {
  const within = (row: string) =>
    `EXISTS (SELECT 1 FROM pc_log_count AS c WHERE c.tbl = 'md_kept' AND c.station = ${row}.station AND (${row}.of, ${row}.key) <= (c.k, c.n)) AND NOT EXISTS (SELECT 1 FROM log_bytes_done AS d WHERE d.tbl = 'md_kept' AND d.station IN ('', ${row}.station))`;
  const add = (row: string, sign: string) =>
    `INSERT INTO log_bytes (tbl, station, id, bytes) SELECT 'md_kept', ${row}.station, ${row}.of, ${sign}${row}.size WHERE ${within(row)} ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes;`;
  const gone = (row: string) => `DELETE FROM log_bytes WHERE tbl = 'md_kept' AND station = ${row}.station AND id = ${row}.of AND bytes = 0;`;
  const name = "pc_log_count_md_kept_";
  return [
    [`${name}was`, `CREATE TRIGGER IF NOT EXISTS ${name}was BEFORE INSERT ON md_kept BEGIN INSERT INTO log_bytes (tbl, station, id, bytes) SELECT 'md_kept', w.station, w.of, -w.size FROM md_kept AS w WHERE w.station = new.station AND w.key = new.key AND ${within("w")} ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes; DELETE FROM log_bytes WHERE tbl = 'md_kept' AND station = new.station AND bytes = 0 AND id IN (SELECT w.of FROM md_kept AS w WHERE w.station = new.station AND w.key = new.key); END`],
    [`${name}put`, `CREATE TRIGGER IF NOT EXISTS ${name}put AFTER INSERT ON md_kept BEGIN ${add("new", "")} ${gone("new")} END`],
    [`${name}set`, `CREATE TRIGGER IF NOT EXISTS ${name}set AFTER UPDATE OF station, key, of, size ON md_kept BEGIN ${add("old", "-")} ${gone("old")} ${add("new", "")} ${gone("new")} END`],
    [`${name}drop`, `CREATE TRIGGER IF NOT EXISTS ${name}drop AFTER DELETE ON md_kept BEGIN ${add("old", "-")} ${gone("old")} END`],
  ];
}

/// What was counted of the trees let go of with a trigger of theirs made again, to be counted anew; where none is kept,
/// all of them counted at once (nothing to count). 1:1 with pion/client-core store's md_kept_bytes.pion.
export const MD_KEPT_RECOUNT = "DELETE FROM log_bytes WHERE tbl = 'md_kept'; DELETE FROM log_bytes_done WHERE tbl = 'md_kept'; INSERT INTO log_bytes_done (tbl, station) SELECT 'md_kept', '' WHERE NOT EXISTS (SELECT 1 FROM md_kept);";

/// `md_kept`'s triggers (`mdKeptTriggers`) made where missing or not these, in the caller's transaction (`md_kept` and
/// `log_bytes` there): what was counted of the trees let go with one made again, to be counted anew, and a station of
/// theirs counted in parts with it. `had`: the triggers as `sqlite_master` keeps them. Whether any was made.
export function ensureMdKeptBytes(sql: Sql, had: ReadonlyMap<string, string>): boolean {
  let remade = false;
  for (const [name, statement] of mdKeptTriggers()) {
    const was = had.get(name);
    if (was !== undefined && spaced(was) === spaced(statement)) continue;
    if (was !== undefined) sql.exec(`DROP TRIGGER ${name}`);
    sql.exec(statement);
    remade = true;
  }
  if (remade) {
    // (none kept yet: nothing to count, those kept from now on counted as they are kept)
    sql.exec(MD_KEPT_RECOUNT);
    if (mdCountCursorTriggers().some(([name]) => had.has(name))) dropLogCountCursor(sql, MD_COUNTED);
  }
  return remade;
}

/// What counts a station of a table a part at a time let go of: its cursor and its triggers (each where it stands).
export function dropLogCountCursor(sql: Sql, table: string): void {
  if (sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pc_log_count'").length > 0) sql.run("DELETE FROM pc_log_count WHERE tbl = ?", [table]);
  for (const [name] of logCountCursorTriggers(table)) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
}

/// The `meta` key of a database whose logs' counts were made again once (`recountLogs`, the register's
/// `log.bytes:again`): pion/client-core's former records import put its rows with `INSERT OR IGNORE`, and each it
/// skipped over a counted log's row ran that log's BEFORE INSERT trigger alone, taking the kept row's length off its
/// count for good (below 0 too, once the rest went), till it put them `WHERE NOT EXISTS` (store's `kept_log_insert`).
export const LOG_RECOUNT = "log_bytes_recount";

/// Whether this database's logs' counts are yet to be looked at once (`LOG_RECOUNT`).
export function logsToRecount(sql: Sql): boolean {
  return sql.all("SELECT 1 FROM meta WHERE key = ?", [LOG_RECOUNT]).length === 0;
}

/// The logs' counts made again once where they may have been kept short: a database the former records were put in
/// (`formerRows`, `imported` 'former records': pion/client-core core_runtime's former_records.pion and
/// former_history.pion alone write them; this core's own import, db/import.ts, puts no row over another) has every
/// count let go of (`resetLogCounts`), to be counted anew a step at a time (`log.bytes`); any other only marked. 1:1
/// with pion/client-core store's transcript_room.pion `recount_logs`.
export function recountLogs(sql: Sql): void {
  if (sql.all("SELECT 1 FROM meta WHERE key = 'formerRows' OR (key = 'imported' AND value = 'former records') LIMIT 1").length > 0) resetLogCounts(sql, () => true);
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 'done')", [LOG_RECOUNT]);
}

/// Every count let go of, to be counted anew (`ensureLogBytes` making a trigger again, `recountLogs`): both tables
/// whole, with no `WHERE` (SQLite empties a table with no trigger on it by its pages, not row by row), and each station
/// counted in parts let go of where its cursor's triggers stand (`had`). 1:1 with pion/client-core store's
/// transcript_room.pion `reset_log_counts`.
export function resetLogCounts(sql: Sql, had: (trigger: string) => boolean): void {
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done;");
  for (const [table] of LOG_CURSOR_TABLES) if (logCountCursorTriggers(table).some(([name]) => had(name))) dropLogCountCursor(sql, table);
}

// A replacement does not fire DELETE. Even an older core writing an entry must retire its previous
// originals. Writers put the new ones after their entry, in the same transaction.
const previewTriggers: [string, string][] = [
  ["entry_preview_put", "CREATE TRIGGER entry_preview_put AFTER INSERT ON entry BEGIN DELETE FROM entry_preview WHERE station = new.station AND thread = new.thread AND n = new.n; END"],
  ["entry_preview_set", "CREATE TRIGGER entry_preview_set AFTER UPDATE ON entry BEGIN DELETE FROM entry_preview WHERE station = old.station AND thread = old.thread AND n = old.n; END"],
  ["entry_preview_drop", "CREATE TRIGGER entry_preview_drop AFTER DELETE ON entry BEGIN DELETE FROM entry_preview WHERE station = old.station AND thread = old.thread AND n = old.n; END"],
];

export function ensureLogBytes(sql: Sql, snapshot?: SchemaSnapshot): void {
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const md = snap.tables.has(MD_COUNTED);
  const logs = [...logTriggers(), ...previewTriggers];
  const triggers = md ? [...logs, ...mdKeptTriggers()] : logs;
  if (
    snap.tables.has("entry_preview") &&
    snap.tables.has("log_bytes") &&
    snap.tables.has("log_bytes_done") &&
    triggers.every(([name, statement]) => {
      const was = snap.triggers.get(name);
      return was !== undefined && spaced(was) === spaced(statement);
    })
  ) {
    return;
  }
  schemaStep(sql, () => {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS entry_preview (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS log_bytes (tbl TEXT NOT NULL, station TEXT NOT NULL, id NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (tbl, station, id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS log_bytes_done (tbl TEXT NOT NULL, station TEXT NOT NULL, PRIMARY KEY (tbl, station)) WITHOUT ROWID;
    `);
    const had = new Map(sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('entry', 'entry_preview', 'transcript', 'md_kept')").map((r) => [String(r[0]), String(r[1])]));
    let remade = false;
    let previews = false;
    for (const [name, statement] of logs) {
      const was = had.get(name);
      if (was !== undefined && spaced(was) === spaced(statement)) continue;
      if (was !== undefined) sql.exec(`DROP TRIGGER ${name}`);
      sql.exec(statement);
      if (name.startsWith("log_bytes_entry_preview_")) previews = true;
      else if (!name.startsWith("entry_preview_")) remade = true;
    }
    // (a trigger missing or not this core's: what was counted may have missed a write; and a station counted in parts
    // with them, its cursor and triggers let go of)
    if (remade) resetLogCounts(sql, (name) => had.has(name));
    else if (previews) {
      // Adding the empty log on upgrade never invalidates counts of the existing logs.
      sql.exec("DELETE FROM log_bytes WHERE tbl = 'entry_preview'; DELETE FROM log_bytes_done WHERE tbl = 'entry_preview';");
      if (logCountCursorTriggers("entry_preview").some(([name]) => had.has(name))) dropLogCountCursor(sql, "entry_preview");
    }
    // (the trees' counts, where they are kept: let go of with the logs' above, or alone with a trigger of theirs made again)
    if (md) ensureMdKeptBytes(sql, had);
  });
}

/// What a chat shows small (an image's thumbnail, a video's poster), kept on the device as its station sent it (base64,
/// as the calls answer it): a file sent never changes, and a chat opened again, the app started anew, shows it without
/// reading it again (on a slow link a chat of screenshots took seconds). `size`: the characters of `bytes`; `used`: when
/// it was last shown (to the day), the least lately shown let go first past FILES_KEPT (account.ts). Both ahead of
/// `bytes`, so what is counted and let go is read without the images. Made as the first is kept (account.ts).
export function ensureFilesKept(sql: Sql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS file_kept (
    station TEXT NOT NULL, session TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, type TEXT NOT NULL,
    size INTEGER NOT NULL, used INTEGER NOT NULL, bytes TEXT NOT NULL, PRIMARY KEY (station, session, name, kind)
  ); CREATE INDEX IF NOT EXISTS file_kept_used ON file_kept (used);`);
}

/// The trees of what agents said (markdown.ts), as read here: a chat's page shows its Markdown read, and reading it is
/// a substantial part of opening a chat, so it is read once on the
/// device, not again each time the app starts. By the text's key (markdown.ts mdKey: the reading that made it, so a
/// core that reads otherwise reads afresh); `of`, the chat (`t:<thread>`) or agent (`s:<session>`) it was read for,
/// let go with it; `size` and `used` as file_kept's (the least lately shown let go first past MD_KEPT, account.ts).
/// Made as the first is kept.
export function ensureMdKept(sql: Sql, counted = false, fresh = false): void {
  sql.exec(MD_LAYOUT.MD_TABLE);
  // (its counts kept with it where the logs' are: `counted`, `log_bytes` there; when `fresh`, `md_kept` did not exist
  // before this call so it cannot have stale triggers, skipping a full scan of `sqlite_master`)
  if (counted) ensureMdKeptBytes(sql, fresh ? new Map<string, string>() : new Map(sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'md_kept'").map((r) => [String(r[0]), String(r[1])])));
}

/// What agents said in Slack and heard from it, read from their transcripts as they are written (elsewhere.ts): kept
/// beyond the transcript's items (let go for room, they are still shown in their chats). Made where missing at every
/// open, as `said`; answers whether it was made now (to be filled from the transcripts held).
export type SlackSaidOpenResult = {
  /// True only for newly created or pre-`refused` tables that need initial fill.
  fillNow: boolean;
  /// True when `slack_said_at` was deferred because `slack_said` already holds rows.
  deferAtIndex: boolean;
  /// True when a resumable background `bot` / `group` / `comma` backfill is queued in `meta`.
  backfillBot: boolean;
  /// True when a resumable background `agent_identity` backfill is queued in `meta`.
  backfillIdentity: boolean;
};

export function ensureSlackSaid(sql: Sql, snapshot?: SchemaSnapshot): boolean {
  return ensureSlackSaidInner(sql, snapshot, false, undefined).fillNow;
}

/// Cold-open variant of `ensureSlackSaid`: never scans `transcript` synchronously when adding `bot`, and defers
/// `slack_said_at` index creation when `slack_said` is non-empty.
export function ensureSlackSaidOnOpen(sql: Sql, snapshot?: SchemaSnapshot, botBackfillDone?: boolean): SlackSaidOpenResult {
  return ensureSlackSaidInner(sql, snapshot, true, botBackfillDone);
}

function ensureSlackSaidInner(
  sql: Sql,
  snapshot: SchemaSnapshot | undefined,
  deferNonEmpty: boolean,
  botBackfillDone: boolean | undefined,
): SlackSaidOpenResult {
  const handleAtIndex = (): boolean => {
    if (snapshot !== undefined && snapshot.indexes.has("slack_said_at")) return false;
    if (snapshot === undefined && sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'slack_said_at'").length > 0) return false;
    if (deferNonEmpty && sql.all("SELECT 1 FROM slack_said WHERE station >= '' LIMIT 1").length > 0) return true;
    try {
      sql.exec(SLACK_SAID_AT_INDEX);
    } catch {
      // No room to make the index: range reads still fall back cleanly to the primary key.
    }
    return false;
  };
  const hasMeta = snapshot !== undefined ? snapshot.tables.has("meta") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").length > 0;
  const isBackfillDone = (): boolean => {
    if (!hasMeta) return true;
    if (botBackfillDone !== undefined) return botBackfillDone;
    try {
      return sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SLACK_SAID_BOT_BACKFILL_KEY])[0]?.[0] === SLACK_SAID_BOT_BACKFILL_DONE;
    } catch {
      return true;
    }
  };
  const clearBackfillDone = (): void => {
    if (hasMeta) sql.run("DELETE FROM meta WHERE key = ?", [SLACK_SAID_BOT_BACKFILL_KEY]);
  };
  const had = snapshot ? snapshot.tables.has("slack_said") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_said'").length > 0;
  const cols = had ? new Set(sql.all("PRAGMA table_info(slack_said)").map((c) => String(c[1]))) : null;
  if (cols !== null && cols.has("refused") && cols.has("agent_identity") && cols.has("bot")) {
    const deferAtIndex = handleAtIndex();
    return { fillNow: false, deferAtIndex, backfillBot: !isBackfillDone(), backfillIdentity: false };
  }
  // Upgrading an existing table that lacks `bot`: add the column and clear any stale done sentinel atomically
  // (returning `fillNow: false`), so cold open never scans/parses 256 MB–1 GB of `transcript` rows and an
  // interrupted upgrade (including DBs that already added `bot` before this fix) resumes cleanly in the background.
  if (cols !== null && cols.has("refused") && cols.has("agent_identity") && !cols.has("bot")) {
    schemaStep(sql, () => {
      sql.exec("ALTER TABLE slack_said ADD COLUMN bot INTEGER NOT NULL DEFAULT 0");
      clearBackfillDone();
    });
    const deferAtIndex = handleAtIndex();
    return { fillNow: false, deferAtIndex, backfillBot: hasMeta, backfillIdentity: false };
  }
  // Upgrading an existing table that only lacks `agent_identity`: on cold open (`deferNonEmpty`), record a durable
  // `meta['slack_identity_fill']` cursor so `slack.identity` backfills outgoing rows in bounded steps after first views.
  if (cols !== null && cols.has("refused") && !cols.has("agent_identity")) {
    const addingBot = !cols.has("bot");
    let backfillIdentity = false;
    schemaStep(sql, () => {
      sql.exec("ALTER TABLE slack_said ADD COLUMN agent_identity TEXT");
      if (addingBot) {
        sql.exec("ALTER TABLE slack_said ADD COLUMN bot INTEGER NOT NULL DEFAULT 0");
        clearBackfillDone();
      }
      if (!deferNonEmpty) {
        sql.exec(`UPDATE slack_said
          SET agent_identity = (
            SELECT CASE WHEN json_valid(t.json)
              THEN CASE WHEN json_type(t.json, '$.agentIdentity') = 'object' THEN json_extract(t.json, '$.agentIdentity') END
            END
            FROM transcript AS t
            WHERE t.station = slack_said.station
              AND t.session = slack_said.session
              AND t.i = slack_said.i
          )
          WHERE rowid > 0 AND out = 1 AND agent_identity IS NULL`);
      } else if (hasMeta && sql.all("SELECT 1 FROM slack_said WHERE station >= '' LIMIT 1").length > 0) {
        sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [SLACK_IDENTITY_FILL_KEY]);
        backfillIdentity = true;
      }
    });
    const deferAtIndex = handleAtIndex();
    return { fillNow: false, deferAtIndex, backfillBot: addingBot ? hasMeta : !isBackfillDone(), backfillIdentity };
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS slack_said (
    station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT,
    user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0,
    refused INTEGER NOT NULL DEFAULT 0, agent_identity TEXT, bot INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k)
  )`);
  // `refused`: the tool itself refused the call (its result an error, not Slack's answer), so nothing left the station.
  // `agent_identity`: the model/effort/runtime of the running agent process when it sent an external post.
  // `bot`: 1 when the inbound external message was tagged `bot` (another platform agent/bot, not a human user).
  const addedRefused = cols !== null && !cols.has("refused");
  if (addedRefused) sql.exec("ALTER TABLE slack_said ADD COLUMN refused INTEGER NOT NULL DEFAULT 0");
  const addedIdentity = cols !== null && !cols.has("agent_identity");
  if (addedIdentity) sql.exec("ALTER TABLE slack_said ADD COLUMN agent_identity TEXT");
  const addedBot = cols !== null && !cols.has("bot");
  if (addedBot) sql.exec("ALTER TABLE slack_said ADD COLUMN bot INTEGER NOT NULL DEFAULT 0");
  const deferAtIndex = handleAtIndex();
  return { fillNow: !had || addedRefused, deferAtIndex, backfillBot: false, backfillIdentity: false };
}

/// One paginated step of `slack.identity` (E3 ③): backfills `slack_said.agent_identity` by PK `(station, session, i, k)`
/// using a durable JSON cursor in `meta['slack_identity_fill']`.
export function slackIdentityFillStep(sql: Sql, limit: number): boolean {
  const n = Math.max(1, limit);
  const row = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SLACK_IDENTITY_FILL_KEY]);
  if (row.length === 0) return false;
  const raw = String(row[0]![0]);
  let cursor: [string, string, number, number] | null = null;
  if (raw !== "1" && raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length === 4 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "number" &&
        typeof parsed[3] === "number"
      ) {
        cursor = [parsed[0], parsed[1], parsed[2], parsed[3]];
      }
    } catch {
      cursor = null;
    }
  }
  const page = cursor === null
    ? sql.all("SELECT station, session, i, k FROM slack_said WHERE station >= '' ORDER BY station, session, i, k LIMIT ?", [n])
    : sql.all(
        "SELECT station, session, i, k FROM slack_said WHERE (station, session, i, k) > (?, ?, ?, ?) ORDER BY station, session, i, k LIMIT ?",
        [cursor[0], cursor[1], cursor[2], cursor[3], n],
      );
  if (page.length === 0) {
    sql.run("DELETE FROM meta WHERE key = ?", [SLACK_IDENTITY_FILL_KEY]);
    return false;
  }
  const last = page[page.length - 1]!;
  const end: [string, string, number, number] = [String(last[0]), String(last[1]), Number(last[2]), Number(last[3])];
  const expr = `(
    SELECT CASE WHEN json_valid(t.json)
      THEN CASE WHEN json_type(t.json, '$.agentIdentity') = 'object' THEN json_extract(t.json, '$.agentIdentity') END
    END
    FROM transcript AS t
    WHERE t.station = slack_said.station AND t.session = slack_said.session AND t.i = slack_said.i
  )`;
  if (cursor === null) {
    sql.run(
      `UPDATE slack_said SET agent_identity = ${expr} WHERE (station, session, i, k) <= (?, ?, ?, ?) AND out = 1 AND agent_identity IS NULL`,
      end,
    );
  } else {
    sql.run(
      `UPDATE slack_said SET agent_identity = ${expr} WHERE (station, session, i, k) > (?, ?, ?, ?) AND (station, session, i, k) <= (?, ?, ?, ?) AND out = 1 AND agent_identity IS NULL`,
      [cursor[0], cursor[1], cursor[2], cursor[3], end[0], end[1], end[2], end[3]],
    );
  }
  if (page.length < n) {
    sql.run("DELETE FROM meta WHERE key = ?", [SLACK_IDENTITY_FILL_KEY]);
    return false;
  }
  sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_IDENTITY_FILL_KEY, JSON.stringify(end)]);
  return true;
}

/// The Slack people a station's agents heard from (`slack_said`'s rows heard with a name), one row a person by their
/// Slack id (a bot's mention, `<@U…>`, its id out of it): when they were first heard, and their name as last heard and
/// when. Kept as `slack_said` is written (account.ts `#heardWho`), so naming them reads these rows, never what was said
/// (every message a station's agents ever heard, read whole as each chat was shown). Made where missing at every open;
/// answers whether it was made now (to be filled from `slack_said`). The index finds a person's rows in `slack_said`
/// again as some of them go.
export function ensureSlackWho(sql: Sql, snapshot?: SchemaSnapshot, deferIndex?: string[]): boolean {
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const had = snap.tables.has("slack_who");
  if (had && snap.indexes.has("slack_said_user")) return false;
  if (!had) sql.exec(`CREATE TABLE IF NOT EXISTS slack_who (
    station TEXT NOT NULL, user TEXT NOT NULL, first INTEGER NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY (station, user)
  ) WITHOUT ROWID`);
  if (!snap.indexes.has("slack_said_user")) {
    if (deferIndex !== undefined && sql.all("SELECT 1 FROM slack_said WHERE station >= '' LIMIT 1").length > 0) {
      deferIndex.push("slack_said_user");
    } else {
      sql.exec(SLACK_SAID_USER_INDEX);
    }
  }
  return !had;
}

/// The full-text index an earlier core kept of `said` (`said_index`, FTS5) taken away: a row's words went from it only
/// as its segments merged, so a chat's messages let go and read again over and over left it some 200 times the words it
/// found (86 MB for 0.46 MB on a Mac), the room it took letting go the messages themselves.
function dropSaidIndex(sql: Sql): void {
  const has = (name: string) => sql.all("SELECT 1 FROM sqlite_master WHERE name = ?", [name]).length > 0;
  for (const trigger of ["said_index_put", "said_index_drop", "said_index_set"]) if (has(trigger)) sql.exec(`DROP TRIGGER ${trigger}`);
  try {
    if (has("said_index")) sql.exec("DROP TABLE said_index");
  } catch {
    // A build without FTS5 cannot take it away: left as it is, nothing writes or reads it.
  }
}

const sessionDetailTriggers = (): [string, string][] => [
  ["session_detail_sync_ins", `CREATE TRIGGER session_detail_sync_ins AFTER INSERT ON session WHEN new.detail IS NOT NULL
      BEGIN
        DELETE FROM session_detail WHERE station = new.station AND key = new.key;
      END`],
  ["session_detail_sync_upd", `CREATE TRIGGER session_detail_sync_upd AFTER UPDATE OF detail ON session WHEN new.detail IS NOT NULL
      BEGIN
        DELETE FROM session_detail WHERE station = new.station AND key = new.key;
      END`],
  ["session_detail_sync_del", `CREATE TRIGGER session_detail_sync_del AFTER DELETE ON session
      BEGIN
        DELETE FROM session_detail WHERE station = old.station AND key = old.key;
      END`],
];

/// Keeps each session's large detail JSON out of the `session` row so summary upserts never rewrite its overflow pages.
/// Triggers invalidate `session_detail` if an older core writes `session.detail` or deletes the parent `session` row.
export function ensureSessionDetail(sql: Sql, snapshot?: SchemaSnapshot): void {
  const snap = snapshot ?? readSchemaSnapshot(sql);
  const want = sessionDetailTriggers();
  if (
    snap.tables.has("session_detail") &&
    want.every(([name, body]) => {
      const was = snap.triggers.get(name);
      return was !== undefined && spaced(was) === spaced(body);
    })
  ) {
    return;
  }
  schemaStep(sql, () => {
    sql.exec("CREATE TABLE IF NOT EXISTS session_detail (station TEXT NOT NULL, key TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (station, key))");
    const had = new Map(sql.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'session'").map((r) => [String(r[0]), String(r[1])]));
    const want = sessionDetailTriggers();
    const same = want.every(([name, body]) => had.has(name) && spaced(had.get(name)!) === spaced(body));
    if (!same) {
      for (const [name] of want) sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
      sql.exec("DELETE FROM session_detail WHERE NOT EXISTS (SELECT 1 FROM session s WHERE s.station = session_detail.station AND s.key = session_detail.key AND s.detail IS NULL)");
      for (const [, body] of want) sql.exec(body);
    }
  });
}

/// How many free pages `giveBackRoomStep` returns to the OS at once (about 1 MB at SQLite's 4 KB page size).
export const ROOM_BACK_PAGES = 256;

/// Whether the database keeps its free pages at its file's end (`auto_vacuum` INCREMENTAL), so that they are given back
/// to the device a part at a time (account.ts `trimTask`): what is let go (an earlier core's search index, transcripts
/// past KEPT) left its pages free in the file, which stayed as large as it ever was (a phone's at 150 MB once the
/// index was gone). A database made before is rewritten once (`VACUUM`: account.ts `vacuumTask`).
export function roomRewritten(sql: Sql): boolean {
  return Number(sql.all("PRAGMA auto_vacuum")[0]?.[0] ?? 0) === 2;
}

/// `room.vacuum` is worth its rewrite where the free pages come to this many bytes, or to one page in `VACUUM_FREE_OF`
/// (maintenance.json: read here, never through maintenance.ts, so what reads the schema alone needs no Effect).
export const VACUUM_FREE_BYTES = (TASKS_JSON as { vacuumWorth: { freeBytes: number } }).vacuumWorth.freeBytes;
export const VACUUM_FREE_OF = (TASKS_JSON as { vacuumWorth: { freeOf: number } }).vacuumWorth.freeOf;

/// Whether rewriting the database (`room.vacuum`) gives enough back to be worth its IO: its free pages come to
/// `VACUUM_FREE_BYTES`, or to a `VACUUM_FREE_OF`th of its pages.
export function vacuumWorth(sql: Sql): boolean {
  const n = (q: string) => Number(sql.all(q)[0]?.[0] ?? 0);
  const free = n("PRAGMA freelist_count");
  if (free === 0) return false;
  return free * n("PRAGMA page_size") >= VACUUM_FREE_BYTES || free * VACUUM_FREE_OF >= n("PRAGMA page_count");
}

/// A database rewritten after chats were let go of (`room.vacuum`: account.ts `roomAgainTask`) only where most of it is
/// free: its free pages come to `VACUUM_FREE_BYTES` and to `VACUUM_AGAIN_OF` times the pages it uses, and what it uses
/// to `VACUUM_AGAIN_WEB_MOST` bytes at most on the web (`web`: its worker's SQLite), `VACUUM_AGAIN_MOST` natively: each
/// copies it in memory (`PRAGMA temp_store = MEMORY`, web/src/core/wasm-sql.ts, client/shell/src/sql.rs). Again where it keeps its free pages at its end (`roomRewritten`); a first time too (`first`: every
/// chat let go of at once, `cache.clearAll`). Else its free pages are cut off a part at a time (`room.trim`), as ever.
export const VACUUM_AGAIN_OF = (TASKS_JSON as { vacuumWorth: { againOf: number } }).vacuumWorth.againOf;
export const VACUUM_AGAIN_WEB_MOST = (TASKS_JSON as { vacuumWorth: { againWebMost: number } }).vacuumWorth.againWebMost;
export const VACUUM_AGAIN_MOST = (TASKS_JSON as { vacuumWorth: { againMost: number } }).vacuumWorth.againMost;
export function vacuumAgainWorth(sql: Sql, web: boolean, first = false): boolean {
  if (!first && !roomRewritten(sql)) return false;
  const n = (q: string) => Number(sql.all(q)[0]?.[0] ?? 0);
  const free = n("PRAGMA freelist_count");
  return vacuumAgainWorthOf(free, n("PRAGMA page_size"), n("PRAGMA page_count") - free, web);
}

/// `vacuumAgainWorth` of a database's pages: `free` free, `used` in use, of `page` bytes each.
export function vacuumAgainWorthOf(free: number, page: number, used: number, web: boolean): boolean {
  return free * page >= VACUUM_FREE_BYTES && free >= VACUUM_AGAIN_OF * used && used * page <= (web ? VACUUM_AGAIN_WEB_MOST : VACUUM_AGAIN_MOST);
}

/// One step of cutting off the free pages at the file's end, `pages` of them in a step of the caller's own (`within`),
/// the log truncated once none is left (`alone`): whether more are left (account.ts `trimTask`).
export function trimRoomStep(sql: Sql, pages: number, ctx: Pick<StepCtx, "within">): Stepped {
  if (!roomRewritten(sql)) return { more: false };
  const free = () => Number(sql.all("PRAGMA freelist_count")[0]?.[0] ?? 0);
  const before = free();
  if (before === 0) return { more: false };
  const w = ctx.within(() => sql.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(pages))})`));
  if (!("done" in w)) return w;
  const after = free();
  if (after > 0 && after < before) return { more: true };
  // (a checkpoint answers a row: read, as `giveBackRoom` reads it; one that cannot be made is made at the next)
  if (after < before) {
    try {
      sql.all("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // The log is truncated at the next checkpoint.
    }
  }
  return { more: false };
}

/// The room the database's file holds and no longer uses given back to the device whole, at once (a test's).
export function giveBackRoom(sql: Sql): void {
  if (!roomRewritten(sql)) {
    sql.exec("PRAGMA auto_vacuum = INCREMENTAL");
    sql.exec("VACUUM");
  }
  sql.exec("PRAGMA incremental_vacuum");
  sql.all("PRAGMA wal_checkpoint(TRUNCATE)");
}

/// The database's version.
export function versionOf(sql: Sql): number {
  const v = sql.all("PRAGMA user_version")[0]?.[0];
  return typeof v === "number" ? v : 0;
}

/// `pending`'s rows not listed yet (`local.ts` `pendingRows` skips `listed: true`), by station: what `json_type` says
/// `true` is JSON's true alone, as `listed === true` reads it; a row that is not JSON is in it.
export const PENDING_UNLISTED = "CREATE INDEX IF NOT EXISTS pending_unlisted ON pending (station, key) WHERE NOT (json_valid(json) AND json_type(json, '$.listed') IS 'true')";

/// Brings the database to VERSION, each migration in a transaction of its own. A database past it is left as it is:
/// false then (it is read only).
export function migrate(sql: Sql): boolean {
  let version = versionOf(sql);
  if (version > VERSION) return false;
  while (version < VERSION) {
    schemaStep(sql, () => {
      sql.exec(MIGRATIONS[version]);
      sql.exec(`PRAGMA user_version = ${version + 1}`);
    });
    version++;
  }
  if (sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'pending_station'").length === 0) {
    sql.exec("CREATE INDEX IF NOT EXISTS pending_station ON pending (station, key)");
  }
  // The new chats not listed yet alone: those listed stay, one for every chat asked for here, and the Pion core's list
  // reads only these (`chat_list.pion` `list_pending_for_stations`).
  if (sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'pending_unlisted'").length === 0) {
    sql.exec(PENDING_UNLISTED);
  }
  // A full (kind, address) index also changes the plan for stationsWithUsage. Only memory windows need it.
  if (sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'station_memory_kind_address'").length === 0) {
    sql.exec("CREATE INDEX IF NOT EXISTS station_memory_kind_address ON station (kind, address) WHERE kind >= 'memory' AND kind < 'memorz'");
  }
  return true;
}
