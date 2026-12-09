// The cache statistic's bounded step (`--builder usage-cache`: stillfail-pion and pion/station builders_usage
// `usage_cache_step`), in TypeScript to compare the program with: the station has no step in TypeScript to fall back to.
// What it runs of it is src/store/usage-cache.ts's (the schema, a session's quarters made, a read).
import type { DatabaseSync } from "node:sqlite";

import {
  CACHE_BACK_MS, CACHE_STEP_SESSIONS, cacheOfSession, DIRTY_READ, FILL_READ_ON, FILL_READ_SAME, hasUsageCache, keptFrom, OLD_QUARTERS,
  SESSION_DONE, SESSION_DROP, SESSION_MADE, SESSION_PUT, STEP_OWED,
} from "../../../src/store/usage-cache.ts";
import { QUARTER_MS } from "../../../src/store/usage-15m.ts";

export * from "../../../src/store/usage-cache.ts";

/// A session's quarters made again and kept, in the caller's write: let go of, put again from the first quarter kept on,
/// its note let go of.
export function writeSession(db: DatabaseSync, session: string, now: number): void {
  const rows = cacheOfSession(db, session, keptFrom(now) * QUARTER_MS);
  db.prepare(SESSION_DROP).run(session);
  const put = db.prepare(SESSION_PUT);
  for (const r of rows) put.run(r.scope, r.quarter, r.session, r.profile, r.runtime, r.model, r.fast, ...r.m);
  db.prepare(SESSION_DONE).run(session);
}

export type UsageCacheStep = { done: boolean; noted: number; made: number };

/// One bounded step, in its own write: while the fill is under way, up to `limit` usage rows from before the statistic
/// was installed looked at, oldest first, their main calls' sessions noted; then up to min(`limit`,
/// CACHE_STEP_SESSIONS) noted sessions made again; then the quarters past CACHE_KEEP_MS before `now` let go of. Done
/// once all is looked at and none is left noted. The reference for builders_usage `usage_cache_step`, which the stations
/// run.
export function usageCacheStep(db: DatabaseSync, now: number, limit = 256): UsageCacheStep {
  if (!hasUsageCache(db)) return { done: true, noted: 0, made: 0 };
  // (nothing to do: no write begun)
  if ((db.prepare(STEP_OWED).get(keptFrom(now) - 1) as { owed: number }).owed === 0) return { done: true, noted: 0, made: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    const fill = db.prepare("SELECT after_at, after_rowid, until, done FROM usage_cache_fill WHERE id = 1").get() as
      { after_at: number | null; after_rowid: number | null; until: number; done: number } | undefined;
    let noted = 0;
    let filled = fill === undefined || fill.done === 1;
    if (!filled && fill !== undefined) {
      type Row = { rowid: number; at: number; session: string; subagent: number };
      const at = fill.after_at ?? fill.until - CACHE_BACK_MS;
      const rows = db.prepare(FILL_READ_SAME).all(at, fill.after_at === null ? -1 : fill.after_rowid, limit) as Row[];
      if (rows.length < limit) rows.push(...db.prepare(FILL_READ_ON).all(at, fill.until, limit - rows.length) as Row[]);
      const note = db.prepare("INSERT OR IGNORE INTO usage_cache_dirty (session) VALUES (?1)");
      const made = db.prepare(SESSION_MADE);
      for (const r of rows) {
        // (a session made since the fill began was made of all its calls: a long one is made once, not a page at a time)
        if (r.subagent !== 0 || made.get(r.session) !== undefined) continue;
        note.run(r.session);
        noted += 1;
      }
      const last = rows.at(-1);
      filled = rows.length < limit;
      db.prepare("UPDATE usage_cache_fill SET after_at = ?, after_rowid = ?, done = ? WHERE id = 1")
        .run(last?.at ?? fill.after_at, last?.rowid ?? fill.after_rowid, filled ? 1 : 0);
    }
    const most = Math.min(limit, CACHE_STEP_SESSIONS);
    const sessions = (db.prepare(DIRTY_READ).all(most) as { session: string }[]).map((r) => r.session);
    for (const s of sessions) writeSession(db, s, now);
    db.prepare(OLD_QUARTERS).run(keptFrom(now) - 1);
    db.exec("COMMIT");
    return { done: filled && sessions.length < most, noted, made: sessions.length };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
