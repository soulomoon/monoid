// The steps src/store/said-state.ts built its lookup by before the reader's builder took them over, kept to compare the
// program with: the station has no step in TypeScript to fall back to. What it still runs is src/store/said-state.ts's.
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasLegacySaid, legacySaidDrainThread, legacySaidReadHead, legacySaidThreadNeedsDrain, LEGACY_SAID_SCAN } from "../../../src/store/legacy-said-build.ts";
import { SAID_INFORMATIONAL, SAID_LATEST, SAID_STATE, SAID_SCAN, SAID_BATCH_SIZE, saidBoundary } from "../../../src/store/said-state.ts";
import type { Latest, State } from "../../../src/store/said-state.ts";

export * from "../../../src/store/said-state.ts";

type Listed = Latest & { at: number; other_n: number | null };
type Window = { head: number; before: number; started?: boolean; selected?: Listed; done?: boolean };
export const SIDEBAR_READY = `SELECT s.n, s.other_n, e.author_kind, e.author, e.at FROM sidebar_said s
  LEFT JOIN entries e ON e.thread=s.thread AND e.n=s.n WHERE s.thread=?1 AND s.head_n=?2 AND s.token IS NULL`;
export const SIDEBAR_PAGE = `SELECT n, author_kind, author, at, ${SAID_INFORMATIONAL} AS routine FROM entries INDEXED BY entries_said
  WHERE thread=?1 AND kind='message' AND letter IS NULL AND n<=?2 ORDER BY n DESC LIMIT ?3`;
export const LEGACY_SIDEBAR_PAGE = `SELECT n, author_kind, author, at,
  CASE WHEN kind='message' AND letter IS NULL THEN ${SAID_INFORMATIONAL} ELSE 1 END AS routine FROM entries
  WHERE thread=?1 AND n<=?2 ORDER BY n DESC LIMIT ?3`;

function advance(db: DatabaseSync, thread: number, legacy: boolean, w: Window, limit: number): number {
  const sql = legacy ? LEGACY_SIDEBAR_PAGE : SIDEBAR_PAGE;
  const rows = db.prepare(!w.started ? sql : sql.replace("n<=?2", "n<?2"))
    .all(thread, w.before, limit) as (Latest & { routine: number; at: number })[];
  w.started = true;
  for (const row of rows) {
    w.before = row.n;
    if (row.routine) continue;
    w.selected ??= { ...row, other_n: null };
    if (row.author_kind !== "person" || row.author !== w.selected.author) {
      w.selected.other_n = row.n;
      w.done = true;
      break;
    }
  }
  if (rows.length < limit) w.done = true;
  return rows.length;
}

/// undefined asks the builder to continue. null is a complete answer.
export function sidebarRead(db: DatabaseSync, thread: number, head: Latest, other: number | null): Listed | null | undefined {
  try {
    const ready = db.prepare(SIDEBAR_READY).get(thread, head.n) as Listed | undefined;
    if (ready) return ready.n === null ? null : ready;
    const w: Window = { head: head.n, before: head.n };
    const legacy = hasLegacySaid(db);
    const first = 4;
    advance(db, thread, legacy, w, first);
    if (!w.done) advance(db, thread, legacy, w, SAID_BATCH_SIZE - first);
    return w.done ? w.selected ?? null : undefined;
  } catch (error) {
    if (!(error instanceof Error) || !/no such (table: sidebar_said|column: (notice|change|e.at))/.test(error.message)) throw error;
    return { ...head, at: (head as Listed).at, other_n: other };
  }
}

function needsSidebar(db: DatabaseSync, thread: number, head: Latest, other: number | null) {
  const kind = head.author_kind === "person" && other !== null
    ? db.prepare("SELECT author_kind FROM entries WHERE thread=? AND n=?").get(thread, other)?.author_kind : head.author_kind;
  return ["station", "ember", "stillfail"].includes(String(kind))
    && !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sidebar_said'").get()
    && !db.prepare(SIDEBAR_READY).get(thread, head.n);
}

export type SaidScan = { thread: number; author: string; token: string; before: number;
  sidebar?: Window; found?: { other: number | null } };
type SaidStep = { done: boolean; visited: number; scan: SaidScan | null };

/// Read at most one small slice of a requested old chat. No lock is held between slices. A guard is invalidated by
/// writes that can change the result, so the last transaction can either publish this answer or safely start again.
export function saidScanStep(db: DatabaseSync, thread: number, scan: SaidScan | null, limit = SAID_BATCH_SIZE,
  mayWrite?: () => boolean): SaidStep {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > SAID_BATCH_SIZE) throw new RangeError("said scan batch must be between 1 and 64");
  if (scan !== null && scan.thread !== thread) throw new Error("said scan belongs to another chat");
  const legacy = hasLegacySaid(db);
  const latest = () => legacy ? legacySaidReadHead(db,thread)
    : { known: true, row: db.prepare(SAID_LATEST).get(thread) as Latest | undefined };
  const state = () => db.prepare(SAID_STATE).get(thread) as State | undefined;
  const done = (): SaidStep => ({ done: true, visited: 0, scan: null });
  const drain = (): SaidStep => {
    if (mayWrite && !mayWrite()) return { done: false, visited: 0, scan };
    return { done: false, visited: legacySaidDrainThread(db,thread,limit), scan };
  };
  // A concurrent old writer may add changed keys between statements. Keep the check and the bounded read in one
  // snapshot, then recheck under the write lock before publishing a boundary.
  const snapshot = <T>(read: () => T): T => {
    db.exec("SAVEPOINT said_scan");
    try { return read(); } finally { db.exec("RELEASE said_scan"); }
  };
  if (legacy && legacySaidThreadNeedsDrain(db,thread)) return drain();
  if (scan === null) {
    const initial = snapshot(() => {
      const head = latest();
      if (!head.row) return { head, done: true };
      const boundary = saidBoundary(state(), head.row);
      return { head, done: boundary.known && !needsSidebar(db, thread, head.row, boundary.other) };
    });
    if (!initial.head.known) return drain();
    if (initial.done) return done();
    if (mayWrite && !mayWrite()) return { done: false, visited: 0, scan: null };
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = latest();
      if (!current.known || (legacy && legacySaidThreadNeedsDrain(db,thread))) {
        db.exec("COMMIT"); return { done: false, visited: 0, scan: null };
      }
      if (!current.row) { db.exec("COMMIT"); return done(); }
      const token = randomBytes(16).toString("hex");
      const boundary = saidBoundary(state(), current.row);
      if (boundary.known) {
        if (!needsSidebar(db, thread, current.row, boundary.other)) { db.exec("COMMIT"); return done(); }
        const head = current.row.n;
        db.prepare(`INSERT INTO sidebar_said(thread,head_n,token) VALUES(?,?,?)
          ON CONFLICT(thread) DO UPDATE SET head_n=excluded.head_n,token=excluded.token,n=NULL,other_n=NULL`).run(thread, head, token);
        db.exec("COMMIT");
        return { done: false, visited: 0, scan: { thread, token, author: current.row.author, before: head, sidebar: { head, before: head } } };
      }
      db.prepare(`INSERT INTO said_state_guard(thread,token,author,other_n,ready) VALUES (?,?,?,NULL,0)
        ON CONFLICT(thread) DO UPDATE SET token=excluded.token,author=excluded.author,other_n=NULL,ready=0`)
        .run(thread, token, current.row.author);
      db.exec("COMMIT");
      return { done: false, visited: 0, scan: { thread, token, author: current.row.author, before: current.row.n } };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  if (scan.sidebar) {
    const w = scan.sidebar;
    const visited = w.done ? 0 : snapshot(() => {
      if (!db.prepare("SELECT 1 FROM sidebar_said WHERE thread=? AND head_n=? AND token=?").get(thread, w.head, scan.token)) return null;
      return advance(db, thread, legacy, w, limit);
    });
    if (visited === null) return { done: false, visited: 0, scan: null };
    if (!w.done || (mayWrite && !mayWrite())) return { done: false, visited, scan };
    db.exec("BEGIN IMMEDIATE");
    try {
      if (legacy && legacySaidThreadNeedsDrain(db, thread)) {
        db.exec("COMMIT");
        return { done: false, visited, scan };
      }
      const current = latest();
      const wrote = current.known && current.row?.n === w.head && db.prepare(`UPDATE sidebar_said SET n=?,other_n=?,token=NULL
        WHERE thread=? AND head_n=? AND token=?`).run(w.selected?.n ?? null, w.selected?.other_n ?? null, thread, w.head, scan.token).changes;
      db.exec("COMMIT");
      return { done: !!wrote, visited, scan: null };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }
  const chunk = snapshot((): { kind: "lost" } | { kind: "drain" } | { kind: "rows"; rows: Latest[] } => {
    const guard = db.prepare("SELECT token FROM said_state_guard WHERE thread=?").get(thread) as { token: string } | undefined;
    if (guard?.token !== scan!.token) return { kind: "lost" };
    if (legacy && legacySaidThreadNeedsDrain(db,thread)) return { kind: "drain" };
    return { kind: "rows", rows: scan!.found === undefined
      ? db.prepare(legacy ? LEGACY_SAID_SCAN : SAID_SCAN).all(thread,scan!.before,limit) as Latest[] : [] };
  });
  if (chunk.kind === "lost") return { done: false, visited: 0, scan: null };
  if (chunk.kind === "drain") return drain();
  let visited = 0;
  if (scan.found === undefined) {
    const rows = chunk.rows;
    visited = rows.length;
    const other = rows.find((row) => row.author_kind !== "person" || row.author !== scan!.author);
    if (other !== undefined) scan.found = { other: other.n };
    else if (rows.length < limit) scan.found = { other: null };
    else scan.before = rows.at(-1)!.n;
  }
  if (scan.found === undefined || (mayWrite && !mayWrite())) return { done: false, visited, scan };
  db.exec("BEGIN IMMEDIATE");
  try {
    const currentGuard = db.prepare("SELECT token FROM said_state_guard WHERE thread=?").get(thread) as { token: string } | undefined;
    if (currentGuard?.token !== scan.token) {
      db.exec("COMMIT");
      return { done: false, visited, scan: null };
    }
    const current = latest();
    if (!current.known || (legacy && legacySaidThreadNeedsDrain(db,thread))) {
      db.exec("COMMIT");
      return { done: false, visited, scan };
    }
    if (current.row !== undefined && (current.row.author_kind !== "person" || current.row.author !== scan.author)) {
      db.exec("COMMIT");
      return { done: false, visited, scan: null };
    }
    if (current.row === undefined) {
      db.prepare("DELETE FROM said_state_guard WHERE thread=? AND token=?").run(thread, scan.token);
    } else {
      const wrote = db.prepare("UPDATE thread_state SET said_other_n=?, said_other_known=1 WHERE thread=? AND said_n=?")
        .run(scan.found.other, thread, current.row.n).changes;
      if (wrote) db.prepare("DELETE FROM said_state_guard WHERE thread=? AND token=?").run(thread, scan.token);
      else db.prepare("UPDATE said_state_guard SET author=?, other_n=?, ready=1 WHERE thread=? AND token=?")
        .run(scan.author, scan.found.other, thread, scan.token);
    }
    const more = current.row && needsSidebar(db, thread, current.row, scan.found.other);
    db.exec("COMMIT");
    return { done: !more, visited, scan: null };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}