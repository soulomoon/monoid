// The agents that wrote in each chat, by chat and name (vault/mine.ts `ownChat`: what other agents said in a chat is no
// owner's own): `agent_writers`, one row a message (`src` 0, entries) or letter (`src` 1, letters) of an agent, kept by
// triggers, and read by stepping from one name to the next (AGENT_WRITER_NEXT) so that a chat of many messages costs no
// more than the names asked for. On a small store (<= BATCH rows of each) Store.open fills it at once; on a larger
// older store it installs the empty table and its triggers at once, and `session-backfill` (`agent-writers-said`,
// `agent-writers-letters`) copies the rows from before in 64-row steps by rowid while `ownChat` answers "not the
// owner's own" until both are complete. The same in Pion: station_store agent_writers.pion, builders_legacy.
// A row left behind by a write SQLite runs no trigger for (an INSERT OR REPLACE's deleted row) only adds a name: one
// more writer than there was, never one fewer.
import type { DatabaseSync } from "node:sqlite";

export const VERSION = 1;
export const BATCH = 64;

const agent = (row: "NEW" | "OLD", src: 0 | 1) =>
  src === 0 ? `${row}.kind = 'message' AND ${row}.author_kind = 'agent'` : `${row}.author_kind = 'agent'`;
const put = (src: 0 | 1) => `INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT NEW.thread, NEW.author, ${src}, NEW.n WHERE ${agent("NEW", src)};`;
const drop = (src: 0 | 1) => `DELETE FROM agent_writers WHERE thread = OLD.thread AND author = OLD.author AND src = ${src} AND n = OLD.n;`;
const triggers = (table: "entries" | "letters", src: 0 | 1, name: string) => [
  `CREATE TRIGGER IF NOT EXISTS ${name}_add AFTER INSERT ON ${table} WHEN ${agent("NEW", src)} BEGIN ${put(src)} END`,
  `CREATE TRIGGER IF NOT EXISTS ${name}_drop AFTER DELETE ON ${table} WHEN ${agent("OLD", src)} BEGIN ${drop(src)} END`,
  `CREATE TRIGGER IF NOT EXISTS ${name}_change AFTER UPDATE ON ${table} WHEN OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.author IS NOT NEW.author OR OLD.author_kind IS NOT NEW.author_kind${src === 0 ? " OR OLD.kind IS NOT NEW.kind" : ""} BEGIN ${drop(src)} ${put(src)} END`,
];

/// Its tables and triggers, a statement each (Pion station_store agent_writers.pion `agent_writers_schema`, the same).
export const AGENT_WRITERS_SCHEMA: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS agent_writers(thread INTEGER NOT NULL, author TEXT NOT NULL, src INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (thread, author, src, n)) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS agent_writers_said_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL, cursor INTEGER, end_id INTEGER) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS agent_writers_letters_meta(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, complete INTEGER NOT NULL, cursor INTEGER, end_id INTEGER) WITHOUT ROWID",
  ...triggers("entries", 0, "agent_writers_said"),
  ...triggers("letters", 1, "agent_writers_letters"),
];

/// A backfill step's copy of one row by its rowid (`?1`), for each source (builders_legacy `agent-writers-said`,
/// `agent-writers-letters`).
export const AGENT_WRITERS_SAID_PUT = "INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT e.thread, e.author, 0, e.n FROM entries e WHERE e.rowid = CAST(?1 AS INTEGER) AND e.kind = 'message' AND e.author_kind = 'agent'";
export const AGENT_WRITERS_LETTERS_PUT = "INSERT OR IGNORE INTO agent_writers(thread, author, src, n) SELECT l.thread, l.author, 1, l.n FROM letters l WHERE l.rowid = CAST(?1 AS INTEGER) AND l.author_kind = 'agent'";

/// A row when both are complete; none while either is being copied, or an error where they are not there yet.
export const AGENT_WRITERS_READY = "SELECT 1 AS ready FROM agent_writers_said_meta s CROSS JOIN agent_writers_letters_meta l WHERE s.id = 1 AND l.id = 1 AND s.version = 1 AND l.version = 1 AND s.complete = 1 AND l.complete = 1";
/// A session's chats, at most `?2` (no order: more than asked for is answered "not the owner's own" whichever they are).
export const AGENT_THREADS = "SELECT thread FROM thread_sessions WHERE session = ?1 LIMIT ?2";
/// The next name after `?2` that an agent wrote under in chat `?1`: a seek in agent_writers' key.
export const AGENT_WRITER_NEXT = "SELECT author FROM agent_writers WHERE thread = ?1 AND author > ?2 ORDER BY author LIMIT 1";

const exists = (db: DatabaseSync, type: string, name: string) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type=? AND name=?").get(type, name) !== undefined;

const METAS = ["agent_writers_said_meta", "agent_writers_letters_meta"] as const;

function installed(db: DatabaseSync): boolean {
  if (!METAS.every((m) => exists(db, "table", m))) return false;
  for (const m of METAS) {
    const row = db.prepare(`SELECT version, complete FROM ${m} WHERE id=1`).get() as { version: number; complete: number } | undefined;
    if (!row) return false;
    if (row.version !== VERSION || (row.complete !== 0 && row.complete !== 1))
      throw new Error("the agents' writers lookup has an unsupported version");
  }
  return true;
}

export function installAgentWriters(db: DatabaseSync): void {
  if (installed(db)) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db)) {
      for (const st of AGENT_WRITERS_SCHEMA) db.exec(st);
      fill(db, "agent_writers_said_meta", "entries", AGENT_WRITERS_SAID_PUT.replace("e.rowid = CAST(?1 AS INTEGER) AND ", ""));
      fill(db, "agent_writers_letters_meta", "letters", AGENT_WRITERS_LETTERS_PUT.replace("l.rowid = CAST(?1 AS INTEGER) AND ", ""));
    }
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}

function fill(db: DatabaseSync, meta: string, source: string, all: string): void {
  if (db.prepare(`SELECT 1 FROM ${meta} WHERE id=1`).get() !== undefined) return;
  if (db.prepare(`SELECT 1 FROM ${source} LIMIT 1 OFFSET ${BATCH}`).get() === undefined)
    db.exec(`${all}; INSERT INTO ${meta} VALUES (1, ${VERSION}, 1, NULL, NULL);`);
  else db.exec(`INSERT INTO ${meta} VALUES (1, ${VERSION}, 0, NULL, (SELECT MAX(rowid) FROM ${source}));`);
}

export function hasAgentWriters(db: DatabaseSync): boolean {
  return exists(db, "table", "agent_writers") && METAS.every((m) => exists(db, "table", m));
}

export function agentWritersReady(db: DatabaseSync): boolean {
  try { return db.prepare(AGENT_WRITERS_READY).get() !== undefined; } catch { return false; }
}

const needs = (db: DatabaseSync, meta: string) => hasAgentWriters(db) && installed(db)
  && (db.prepare(`SELECT complete FROM ${meta} WHERE id=1`).get() as { complete: number }).complete === 0;
export const agentWritersSaidNeedsWork = (db: DatabaseSync) => needs(db, "agent_writers_said_meta");
export const agentWritersLettersNeedsWork = (db: DatabaseSync) => needs(db, "agent_writers_letters_meta");

/// The other agents that wrote in session `session`'s chats, at most `most` (more than there are once `most` are
/// found): from each of its chats (at most `most`), stepping name to name, so that no more than `most + 1` seeks are
/// made in each. None (`null`) while the lookup is not ready, or the session is in more chats than `most`: then no
/// answer can be given in so few reads, and `ownChat` takes that as "not the owner's own".
export function agentWriters(db: DatabaseSync, session: string, most: number): string[] | null {
  if (!agentWritersReady(db)) return null;
  const threads = db.prepare(AGENT_THREADS).all(session, most + 1) as { thread: number | bigint }[];
  if (threads.length > most) return null;
  const next = db.prepare(AGENT_WRITER_NEXT);
  const found = new Set<string>();
  for (const { thread } of threads) {
    let after = "";
    for (let step = 0; step <= most + 1 && found.size < most; step++) {
      const row = next.get(thread, after) as { author: string } | undefined;
      if (row === undefined) break;
      if (row.author !== session) found.add(row.author);
      after = row.author;
    }
    if (found.size >= most) break;
  }
  return [...found].sort();
}
