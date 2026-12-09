import type { DatabaseSync } from "node:sqlite";
import { hasLegacySaid, legacySaidLatest } from "./legacy-said-build.ts";

export const SAID_LATEST = "SELECT n, author_kind, author FROM entries INDEXED BY entries_said WHERE thread = ?1 AND kind = 'message' AND letter IS NULL ORDER BY n DESC LIMIT 1";
export const SAID_STATE = `SELECT s.said_n, s.said_other_n, s.said_other_known,
    g.author AS guard_author, g.other_n AS guard_other_n, g.ready AS guard_ready
  FROM thread_state s LEFT JOIN said_state_guard g ON g.thread = s.thread WHERE s.thread = ?1
  UNION ALL SELECT NULL, NULL, NULL, g.author, g.other_n, g.ready FROM said_state_guard g
    WHERE g.thread = ?1 AND NOT EXISTS (SELECT 1 FROM thread_state s WHERE s.thread = ?1) LIMIT 1`;
export const SAID_SCAN = `SELECT n, author_kind, author FROM entries INDEXED BY entries_said
  WHERE thread = ?1 AND kind = 'message' AND letter IS NULL AND n < ?2 ORDER BY n DESC LIMIT ?3`;
export const SAID_BATCH_SIZE = 64;
/// Whether the message at ?2 of thread ?1 is the station's own notice that asks nothing of anyone: a run change (an
/// account, model or effort switched: `change`) or one of these codes, not a failure's (`⚠️`, `failed`). Such a notice
/// at a chat's end leaves it read (reference/store.ts `saidOf`, stillfail-pion `said_past_station`); every other
/// station message counts (a failure, a person's words it relays: `station.cc.said`, `station.relay.opening`).
export const SAID_INFORMATIONAL = "SELECT 1 AS x FROM entries WHERE thread = ?1 AND n = ?2 AND kind = 'message' AND author_kind = 'station' AND COALESCE(text, '') NOT LIKE '⚠️%' AND (change IS NOT NULL OR (json_valid(notice) AND COALESCE(json_extract(notice, '$.failed'), 0) = 0 AND json_extract(notice, '$.key') IN ('station.notice.runAccountChanged', 'station.notice.runChanged', 'station.notice.compacted', 'station.notice.cleared', 'station.notice.afresh', 'station.notice.afreshCold', 'station.notice.overageCredits', 'station.notice.overageCreditsUnlimited', 'station.session.opened')))";

export type Latest = { n: number; author_kind: string; author: string };
export type State = { said_n: number | null; said_other_n: number | null; said_other_known: number | null;
  guard_author: string | null; guard_other_n: number | null; guard_ready: number | null };

/// The guard can also hold a rare result for a thread whose old writer removed its thread_state row. It is invalidated
/// by the same triggers as a scan in progress, and remains valid across appends by that same person.
export function saidBoundary(state: State | undefined, latest: Latest): { known: boolean; other: number | null } {
  if (latest.author_kind !== "person") return { known: true, other: latest.n };
  if (state?.said_n === latest.n && state.said_other_known === 1) return { known: true, other: state.said_other_n };
  if (state?.guard_ready === 1 && state.guard_author === latest.author) return { known: true, other: state.guard_other_n };
  return { known: false, other: null };
}

// The sidebar needs the latest message not written by the latest person. Keep that boundary in the thread state page
// already changed by each append; a run of messages from the same person leaves the boundary alone.
const eligible = "NEW.kind = 'message' AND NEW.letter IS NULL";
const conflict = `(EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.n = NEW.n)
  OR (NEW.ts IS NOT NULL AND EXISTS (SELECT 1 FROM entries e WHERE e.thread = NEW.thread AND e.ts = NEW.ts)))`;
// REPLACE can also displace a row from a different thread by rowid without firing its DELETE triggers.
const rowidVictim = "SELECT thread FROM entries WHERE rowid=NEW.rowid AND kind='message' AND letter IS NULL";

// A trigger cannot wait for the old lookup's dirty keys to be folded. A source tail can prove the latest message
// without walking those keys; if it cannot, leave the boundary unknown for the existing reader/worker to resolve.
// Most appends only need the first row. A completed lookup with at most 64 pending keys is also bounded and can
// answer across a longer run of edits. Otherwise the lazy source probe reads at most 65 rows from this thread.
function legacyWriteHead(except?: string): string {
  const where = `thread=NEW.thread${except === undefined ? "" : ` AND n != ${except}`}`;
  const ordinary = "kind='message' AND letter IS NULL";
  const bounded = `(SELECT scanned FROM legacy_said_meta WHERE id=1)=1 AND NOT EXISTS (
    SELECT 1 FROM legacy_said_dirty WHERE ${where} LIMIT 1 OFFSET 64)`;
  const staged = `(SELECT n FROM (${legacySaidLatest(except).replaceAll("?1", "NEW.thread")}))`;
  return `WITH said_write_first AS MATERIALIZED (
    SELECT n,kind,letter FROM entries WHERE ${where} ORDER BY n DESC LIMIT 1
  ), said_write_probe AS MATERIALIZED (
    SELECT n,kind,letter FROM entries WHERE ${where} ORDER BY n DESC LIMIT 65
  ) SELECT
    CASE WHEN (SELECT n FROM said_write_first) IS NULL THEN NULL
      WHEN (SELECT ${ordinary} FROM said_write_first) THEN (SELECT n FROM said_write_first)
      WHEN ${bounded} THEN ${staged}
      ELSE (SELECT n FROM said_write_probe WHERE ${ordinary} ORDER BY n DESC LIMIT 1) END AS n,
    CASE WHEN (SELECT n FROM said_write_first) IS NULL THEN 1
      WHEN (SELECT ${ordinary} FROM said_write_first) THEN 1
      WHEN ${bounded} THEN 1
      WHEN EXISTS (SELECT 1 FROM said_write_probe WHERE ${ordinary}) THEN 1
      WHEN (SELECT COUNT(*) FROM said_write_probe)<65 THEN 1 ELSE 0 END AS known`;
}

function stateWriters(legacy: boolean): { addState: string; beforeInsert: string } {
  const source = legacy ? "legacy_said" : "entries INDEXED BY entries_said";
  const filter = legacy ? "" : " AND kind = 'message' AND letter IS NULL";
  const prior = `(SELECT n FROM ${source} WHERE thread = NEW.thread${filter} ORDER BY n DESC LIMIT 1)`;
  const other = legacy ? `(SELECT CASE WHEN p.known=1 AND p.n IS NULL THEN 0 ELSE 1 END
    FROM (${legacyWriteHead("NEW.n")}) p)`
    : `EXISTS (SELECT 1 FROM ${source} WHERE thread = NEW.thread${filter} AND n != NEW.n LIMIT 1)`;
  const same = `EXISTS (SELECT 1 FROM entries p WHERE p.thread = NEW.thread AND p.n = ${prior}
    AND p.author_kind = 'person' AND p.author = NEW.author)`;
  const appendSame = legacy ? `(${eligible} AND NEW.author_kind='person' AND COALESCE((
    SELECT p.known=1 AND p.n IS NOT NULL AND NEW.n>p.n AND EXISTS (
      SELECT 1 FROM entries e WHERE e.thread=NEW.thread AND e.n=p.n
        AND e.author_kind='person' AND e.author=NEW.author)
    FROM (${legacyWriteHead()}) p),0))`
    : `(${eligible} AND NEW.author_kind = 'person' AND NEW.n > ${prior} AND ${same})`;
  // An upsert evaluates its proposed values even when it will update the existing row. Only a new state row needs
  // the other-message lookup; the update arm retains the existing boundary.
  const initialKnown = legacy
    ? `CASE WHEN EXISTS (SELECT 1 FROM thread_state WHERE thread=NEW.thread) THEN 0
        WHEN ${eligible} AND NOT ${other} THEN 1 ELSE 0 END`
    : `CASE WHEN ${eligible} AND NOT ${other} THEN 1 ELSE 0 END`;
  // A BEFORE INSERT trigger can itself insert another message. Compute the new boundary after the row lands, against
  // the current previous message and state; otherwise an outer insert can reuse the boundary of its nested insert.
  const previous = legacy ? legacyWriteHead("NEW.n") : `SELECT
    (SELECT n FROM entries INDEXED BY entries_said WHERE thread=NEW.thread AND n != NEW.n
      AND kind='message' AND letter IS NULL ORDER BY n DESC LIMIT 1) AS n,1 AS known`;
  const afterState = `(said_other_known,said_other_n) = (
    WITH previous AS MATERIALIZED (${previous}),
    previous_context AS MATERIALIZED (
      SELECT previous.n,previous.known,
        EXISTS (SELECT 1 FROM entries p WHERE p.thread=NEW.thread AND p.n=previous.n
          AND p.author_kind='person' AND p.author=NEW.author) AS same
      FROM previous
    )
    SELECT said_other_known,said_other_n WHERE NOT (${eligible})
    UNION ALL
    SELECT CASE
      WHEN p.known=0 THEN 0
      WHEN p.n IS NOT NULL AND NEW.n <= p.n THEN 0
      WHEN NEW.author_kind != 'person' OR p.n IS NULL OR NOT p.same THEN 1
      WHEN said_n = p.n THEN said_other_known ELSE 0 END,
    CASE
      WHEN p.known=0 THEN said_other_n
      WHEN p.n IS NOT NULL AND NEW.n <= p.n THEN said_other_n
      WHEN NEW.author_kind != 'person' OR p.n IS NULL THEN NULL
      WHEN NOT p.same THEN p.n
      WHEN said_n = p.n THEN said_other_n ELSE NULL END
    FROM previous_context p WHERE ${eligible}
  )`;
  const addState = `CREATE TRIGGER thread_state_add AFTER INSERT ON entries BEGIN
  -- said_after_insert_v2
  INSERT INTO thread_state (thread, last_n, said_n, person_n, letters, said_other_known)
    VALUES (NEW.thread, NEW.n,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NULL THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.author_kind = 'person' THEN NEW.n END,
      CASE WHEN NEW.kind = 'message' AND NEW.letter IS NOT NULL THEN 1 ELSE 0 END,
      ${initialKnown})
  ON CONFLICT (thread) DO UPDATE SET
    last_n = MAX(last_n, excluded.last_n),
    said_n = CASE WHEN excluded.said_n IS NULL THEN said_n WHEN said_n IS NULL THEN excluded.said_n ELSE MAX(said_n, excluded.said_n) END,
    person_n = CASE WHEN excluded.person_n IS NULL THEN person_n WHEN person_n IS NULL THEN excluded.person_n ELSE MIN(person_n, excluded.person_n) END,
    letters = letters + excluded.letters,
    ${afterState};
  INSERT INTO thread_people SELECT NEW.thread, NEW.author, NEW.n WHERE NEW.kind = 'message' AND NEW.author_kind = 'person'
  ON CONFLICT (thread, author) DO UPDATE SET first_n = MIN(first_n, excluded.first_n);
END;`;

  const beforeInsert = `CREATE TRIGGER said_state_before_insert BEFORE INSERT ON entries
  WHEN ${eligible} OR ${conflict} OR EXISTS (${rowidVictim}) BEGIN
  -- said_after_insert_v2
  -- A replacement can remove an entry without firing DELETE triggers. An old-history scan stays valid across an
  -- append by the same person, but any other eligible insertion can change the boundary it is looking for.
  DELETE FROM said_state_guard WHERE thread = NEW.thread
    AND (${conflict} OR (${eligible} AND NOT COALESCE(${appendSame}, 0)));
  UPDATE thread_state SET said_other_known=0 WHERE thread=NEW.thread AND ${conflict};
  DELETE FROM said_state_guard WHERE thread = (${rowidVictim});
  UPDATE thread_state SET said_other_known=0 WHERE thread = (${rowidVictim});
END;`;
  return { addState,beforeInsert };
}

const changed = "OLD.thread IS NOT NEW.thread OR OLD.n IS NOT NEW.n OR OLD.rowid IS NOT NEW.rowid OR OLD.kind IS NOT NEW.kind OR OLD.author_kind IS NOT NEW.author_kind OR OLD.author IS NOT NEW.author OR OLD.letter IS NOT NEW.letter OR OLD.ts IS NOT NEW.ts";
const invalidate = `
CREATE TRIGGER said_state_before_delete BEFORE DELETE ON entries BEGIN
  DELETE FROM said_state_guard WHERE thread = OLD.thread;
  UPDATE thread_state SET said_other_known = 0 WHERE thread = OLD.thread;
END;
CREATE TRIGGER said_state_before_update BEFORE UPDATE OF thread,n,rowid,_rowid_,oid,kind,author_kind,author,letter,ts ON entries
  WHEN ${changed} BEGIN
  -- said_rowid_v2
  DELETE FROM said_state_guard WHERE thread IN (OLD.thread, NEW.thread);
  UPDATE thread_state SET said_other_known = 0 WHERE thread IN (OLD.thread, NEW.thread);
  DELETE FROM said_state_guard WHERE thread = (${rowidVictim} AND OLD.rowid IS NOT NEW.rowid);
  UPDATE thread_state SET said_other_known=0 WHERE thread = (${rowidVictim} AND OLD.rowid IS NOT NEW.rowid);
END;`;

/// Add coverage without walking existing messages. Existing threads are unknown until requested; new appends maintain
/// what can be known from the immediately preceding message. No old usage or messages are rebuilt here.
export function installSaidState(db: DatabaseSync): void {
  const installed = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'said_state_guard'").get() !== undefined;
  const legacy = hasLegacySaid(db);
  const current = () => {
    const source = legacy ? "said_write_probe" : "entries_said";
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
    const writes = ["said_state_before_insert", "thread_state_add"].every((name) => {
      const sql = (trigger.get(name) as { sql: string } | undefined)?.sql ?? "";
      return sql.includes(source) && sql.includes("said_after_insert_v2");
    });
    return writes && ((trigger.get("said_state_before_update") as { sql: string } | undefined)?.sql ?? "").includes("said_rowid_v2");
  };
  if (installed() && current()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const { addState,beforeInsert } = stateWriters(legacy);
    if (!installed()) {
      db.exec(`ALTER TABLE thread_state ADD COLUMN said_other_n INTEGER;
        ALTER TABLE thread_state ADD COLUMN said_other_known INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE said_state_guard(thread INTEGER PRIMARY KEY, token TEXT NOT NULL,
          author TEXT, other_n INTEGER, ready INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
        DROP TRIGGER thread_state_add;
        ${addState}
        ${beforeInsert}
        ${invalidate}`);
    } else if (!current()) {
      db.exec(`DROP TRIGGER IF EXISTS thread_state_add; DROP TRIGGER IF EXISTS said_state_before_insert;
        DROP TRIGGER IF EXISTS said_state_before_delete; DROP TRIGGER IF EXISTS said_state_before_update;
        ${addState} ${beforeInsert} ${invalidate}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}
