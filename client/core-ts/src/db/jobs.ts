// Station jobs table reads and writes (account.ts).
import type { SqlRow, SqlValue } from "../host.ts";
import { type DbEnv, type J, K, get, idText, parse, placesFor, str } from "./collection.ts";

/// How many jobs over (`open = 0`) an account's database keeps, the latest written: what a card of one shows, of those
/// no longer kept read again as it is shown (station/sync.ts `jobShown`). Kept whole, every job any station told of
/// (most of them a moment's work in the background of a session) took one device 297,000 rows, 848 MB.
export const CLOSED_JOBS_KEPT = 200;

/// A job's row put (`#putJobRow`): `INSERT OR REPLACE` (a new `rowid`) only where the row held differs in any column.
export const JOB_PUT =
  "INSERT OR REPLACE INTO job (station, id, session, open, ord, chat, json) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE NOT EXISTS (SELECT 1 FROM job WHERE station = ?1 AND id = ?2 AND session IS ?3 AND open IS ?4 AND ord IS ?5 AND chat IS ?6 AND json IS ?7)";

export class JobsStore {
  readonly #env: DbEnv;
  /// Jobs written over since the last let go (`pruneClosed`): a database past its room for them has them let go.
  closedWritten = 0;

  constructor(env: DbEnv) {
    this.#env = env;
  }

  jobItem(station: string, id: string, json: SqlValue, chat: SqlValue, fromDb = true): J {
    return this.#env.cached(K("jobitem", station, id), json, (job) => {
      if (chat !== null && chat !== undefined) job.chat = parse(chat);
      return job;
    }, fromDb);
  }

  /// For job.stop only. The list keeps chat separately, while an event can carry it in the job.
  jobForMove(station: string, id: string): J {
    const row = this.#env.sql.all("SELECT ord, json, chat, open FROM job WHERE station = ? AND id = ?", [station, id])[0];
    if (!row) return undefined;
    const job = parse(row[1]);
    return { session: get(job, "session"), chat: get(job, "chat") ?? (row[2] == null ? null : parse(row[2])) };
  }

  /// A job as it is now.
  job(station: string, id: string): J {
    const kept = this.#env.cache.get(K("job", station, id));
    if (kept !== undefined && kept !== null) return kept;
    const r = this.#env.sql.all("SELECT json FROM job WHERE station = ? AND id = ?", [station, id])[0];
    return r ? this.#env.cached(K("job", station, id), r[0]) : undefined;
  }

  /// A station's open jobs as read (GET /jobs), each with its chat.
  setJobs(station: string, list: J[], confirmed: number | null): void {
    this.#env.write(() => {
      const was = new Map<string, SqlRow>();
      // Only open jobs can be retained or need closing. An incoming closed job is written anew either way.
      for (const r of this.#env.sql.all("SELECT id, ord, json, chat, open FROM job WHERE station = ? AND open = 1", [station])) was.set(String(r[0]), r);
      const items: [string, J][] = [];
      const seen = new Set<string>();
      for (const j of list) {
        const id = idText(get(j, "id"));
        if (id === null || seen.has(id)) continue;
        seen.add(id);
        items.push([id, j]);
      }
      const places = placesFor(items.map(([id]) => (was.get(id)?.[4] === 1 ? (was.get(id)![1] as number) : null)));
      let changed = false;
      items.forEach(([id, item], i) => {
        const job = { ...item };
        const chat = job.chat === undefined ? null : JSON.stringify(job.chat);
        delete job.chat;
        const json = JSON.stringify(job);
        const r = was.get(id);
        if (r && r[4] === 1 && r[1] === places[i] && r[2] === json && r[3] === chat) return;
        changed = true;
        this.#putJobRow(station, id, json, chat, 1, places[i], str(get(job, "session")));
      });
      for (const [id, r] of was) {
        if (seen.has(id) || r[4] !== 1) continue;
        changed = true;
        this.#close(station, id);
        this.#env.loadedList(station, "jobs")?.delete(id);
        this.#env.tell({ topic: "jobs", station });
      }
      this.#env.markListed(station, "jobs", confirmed, changed);
    });
  }

  /// An open job's row over now, written anew (`INSERT OR REPLACE` of itself): a new `rowid`, the latest, as `putJob`
  /// gives one, so a job up for days (a dev server) is among the latest kept as it ends (`pruneClosed`), not the first
  /// let go.
  #close(station: string, id: string): void {
    this.#env.run("INSERT OR REPLACE INTO job (station, id, session, open, ord, chat, json) SELECT station, id, session, 0, ord, chat, json FROM job WHERE station = ? AND id = ?", [station, id]);
    this.closedWritten++;
  }

  /// Written anew (a new `rowid`, the latest kept) only where the row held differs in any column: one said again as it
  /// is held writes nothing and keeps its `rowid` (Pion `sync::sql_job_upsert`, the same statement).
  #putJobRow(station: string, id: string, json: string, chat: string | null, open: number, ord: number, session: string | null): void {
    this.#env.run(JOB_PUT, [station, id, session, open, ord, chat, json]);
    this.#env.cache.delete(K("job", station, id));
    this.#env.cache.delete(K("jobitem", station, id));
    const list = this.#env.loadedList(station, "jobs");
    if (open) list?.set(id, this.jobItem(station, id, json, chat, false), [ord]);
    else list?.delete(id);
    this.#env.tell({ topic: "jobs", station });
    this.#env.tell({ topic: "job", station, id });
  }

  /// A job as an event has it: as it is now, among the open ones while it is open (with any chat a station from
  /// before said; otherwise views name it from the sidebar). Newly open jobs are placed directly once the station's
  /// open list has been loaded, avoiding a full `/jobs?chats=0` re-read across every connected client. One over that
  /// was never held here is not written unless `keepClosed` (it is shown, or read for being shown): of hundreds of
  /// stations' short jobs in the background, none of which any page shows, each was a row and a write.
  putJob(station: string, job: J, open: boolean, keepClosed = true): boolean {
    const id = idText(get(job, "id"));
    if (id === null) return false;
    if (!open && !keepClosed && this.#env.sql.all("SELECT 1 FROM job WHERE station = ? AND id = ?", [station, id]).length === 0) return false;
    this.#env.write(() => {
      const r = this.#env.sql.all("SELECT ord, json, chat, open FROM job WHERE station = ? AND id = ?", [station, id])[0];
      const json = JSON.stringify(job);
      const wasOpen = r?.[3] === 1;
      const nowOpen = open && (wasOpen || this.#env.listed(station, "jobs")) ? 1 : 0;
      if (r && r[1] === json && (r[3] as number) === nowOpen) return;
      let ord: number;
      if (nowOpen === 1 && !wasOpen) {
        const minRow = this.#env.sql.all("SELECT MIN(ord) FROM job WHERE station = ? AND open = 1", [station])[0];
        const minOrd = typeof minRow?.[0] === "number" ? minRow[0] : null;
        ord = minOrd === null ? 0 : minOrd - 1;
      } else {
        ord = (r?.[0] as number | undefined) ?? 0;
      }
      if (nowOpen === 0) this.closedWritten++;
      this.#putJobRow(station, id, json, (r?.[2] as string | null | undefined) ?? null, nowOpen, ord, str(get(job, "session")));
    });
    return false;
  }

  /// A job gone from its station (`job-removed`): its row let go of, off the open ones at once. Answers whether it was
  /// among them.
  dropJob(station: string, id: string): boolean {
    let was = false;
    this.#env.write(() => {
      const r = this.#env.sql.all("SELECT open FROM job WHERE station = ? AND id = ?", [station, id])[0];
      if (!r) return;
      was = r[0] === 1;
      this.#env.run("DELETE FROM job WHERE station = ? AND id = ?", [station, id]);
      this.#env.cache.delete(K("job", station, id));
      this.#env.cache.delete(K("jobitem", station, id));
      this.#env.loadedList(station, "jobs")?.delete(id);
      if (was) this.#env.tell({ topic: "jobs", station });
      this.#env.tell({ topic: "job", station, id });
    });
    return was;
  }

  /// A session gone from its station: its jobs no longer among the open ones (its station ends them with it), at once.
  /// (`job_open`: the station's open ones are few, its jobs of before many.)
  closeSessionJobs(station: string, session: string): void {
    this.#env.write(() => {
      const found = this.#env.sql.all("SELECT id FROM job INDEXED BY job_open WHERE station = ? AND open = 1 AND session = ?", [station, session]);
      if (found.length === 0) return;
      for (const r of found) {
        const id = String(r[0]);
        this.#close(station, id);
        this.#env.cache.delete(K("jobitem", station, id));
        this.#env.loadedList(station, "jobs")?.delete(id);
      }
      this.#env.tell({ topic: "jobs", station });
    });
  }

  /// What one step of letting go of the jobs over past the latest CLOSED_JOBS_KEPT written (by `rowid`, as each was last
  /// put in: `INSERT OR REPLACE` gives it a new one) looks at: the oldest first, of those after `after` (the `rowid` the
  /// step before reached), at most `most`; none where none is left past them. Its reads walk the table's own order from
  /// either end, no index, and stop at once: of a database within them, one short look (and nothing written).
  closedPast(after: number, most: number): SqlRow[] | null {
    const sql = this.#env.sql;
    const edge = sql.all("SELECT rowid FROM job NOT INDEXED WHERE open = 0 ORDER BY rowid DESC LIMIT 1 OFFSET ?", [CLOSED_JOBS_KEPT - 1])[0]?.[0];
    if (typeof edge !== "number") return null;
    const found = sql.all("SELECT rowid, station, id FROM job NOT INDEXED WHERE rowid > ? AND rowid < ? AND open = 0 ORDER BY rowid LIMIT ?", [after, edge, most]);
    return found.length === 0 ? null : found;
  }

  /// Those `closedPast` found let go of, sparing those `spared` (shown), in a step of the caller's own (account.ts
  /// `pruneTask`): the `rowid` it reached.
  pruneClosed(found: readonly SqlRow[], spared: (station: string, id: string) => boolean): number {
    for (const [rowid, station, id] of found) {
      if (spared(String(station), String(id))) continue;
      this.#env.sql.run("DELETE FROM job WHERE rowid = ?", [rowid as number]);
      // (over, it was in no open list: only what was kept of it as itself goes)
      this.#env.cache.delete(K("job", String(station), String(id)));
      this.#env.cache.delete(K("jobitem", String(station), String(id)));
    }
    return found[found.length - 1]![0] as number;
  }
}
