// Kept small files (`file_kept`), parsed Markdown trees (`md_kept`), log byte counts (`log_bytes`), and cache usage (account.ts).
import type { Sql, SqlRow, SqlValue } from "../host.ts";
import { TITLED } from "../titles.ts";
import { type DbEnv, type J, type MdPut, parse } from "./collection.ts";
import { type SchemaSnapshot, dropLogCountCursor, ensureFilesKept, ensureLogBytes, ensureMdKept, LOG_COUNT_CURSOR, LOG_CURSOR_TABLES, logCountCursorTriggers, logSize, logsToRecount, MD_COUNTED, recountLogs } from "./schema.ts";

/// What chats show small, kept (`file_kept`, in characters of base64): at most this much, let go to FILES_KEPT_TO of it
/// past that; one larger than FILE_KEPT_MOST is not kept (a thumbnail is a few dozen KB). When one was shown is noted
/// at most once in FILE_SHOWN_EVERY: a note writes its row again, the image with it.
const FILES_KEPT = 64 * 1024 * 1024;
const FILES_KEPT_TO = 0.8;
/// The agents' sessions whose kept files' names are held in memory (`#keptOf`), the first read let go first.
const KEPT_OF_MOST = 256;
const FILE_KEPT_MOST = 1024 * 1024;
const FILE_SHOWN_EVERY = 86_400_000;
/// The trees of agents' words kept (`md_kept`, in characters of their JSON), as file_kept's: at most this much, let go
/// to MD_KEPT_TO of it past that, when one was shown noted at most once in MD_SHOWN_EVERY.
const MD_KEPT = 32 * 1024 * 1024;
const MD_KEPT_TO = 0.8;
/// Maximum rows evicted from `md_kept` per cooperative flush turn.
const MD_EVICT_PAGE = 128;
/// How many trees one statement reads (`keptMdMany`): under SQLite's bound on a statement's parameters.
const MD_MANY = 200;
/// The sizes of the trees keyed by a JSON list of keys kept for a station (`flushMd`; store's md.pion `sql_md_sizes`).
const MD_SIZES = "SELECT m.key, m.size FROM json_each(?) AS k CROSS JOIN md_kept AS m WHERE m.station = ? AND m.key = k.value";

export type KeptCacheLogs = {
  entryPreviews: boolean;
  clearLogCache(): void;
  forgetEntries(station: string, thread: number): void;
  tellLog(table: string, station: string, id: string, put?: number[] | null): void;
};

export class KeptCacheStore {
  readonly #env: DbEnv;
  readonly #logs: KeptCacheLogs;
  /// Whether `file_kept` is there (made as the first file is kept).
  #filesKept = false;
  /// What is kept of each agent's session (`station␁session`): its files' `name␁kind`, read in one statement as the first
  /// of them is asked (by the primary key's first columns), then kept level with every write and deletion of `file_kept`
  /// here, and let go of whole where a burst is rolled back. A chat drawn again asks of each of its files twice
  /// (views.ts `held`: a thumbnail, a poster), on every chat topic rebuild while an agent is working: 1,500 statements a
  /// change for a chat of 25 files over 30 changes, now none once its sessions are read.
  readonly #keptOf = new Map<string, Set<string>>();
  /// Whether `md_kept` is there (made as the first tree is kept), and what its trees take (counted at the first kept).
  #mdKept = false;
  #mdKeptEver = false;
  #mdSize: number | null = null;
  #mdEvicting = false;
  /// Whether `log_bytes` is kept (schema.ts ensureLogBytes).
  #logBytes = false;
  /// The tables whose every station's logs are counted in `log_bytes` (`countLogsStep`), as far as this core knows.
  #logsCounted = new Set<string>();
  /// What the transcripts take as last counted (`transcriptsUsed`), till anything is written.
  #transcripts: number | null | undefined = undefined;

  constructor(env: DbEnv, logs: KeptCacheLogs) {
    this.#env = env;
    this.#logs = logs;
  }

  openLogBytes(snapshot?: SchemaSnapshot): void {
    try {
      ensureLogBytes(this.#env.sql, snapshot);
      this.#logBytes = true;
      this.#logs.entryPreviews = true;
    } catch {
      // No room to make it: what each chat keeps is counted of its rows this time.
    }
  }

  openMediaTables(snapshot?: SchemaSnapshot): void {
    // Made as the first file is kept: a database that keeps none has no room taken for it.
    this.#filesKept = snapshot ? snapshot.tables.has("file_kept") : this.#env.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'file_kept'").length > 0;
    this.#mdKept = snapshot ? snapshot.tables.has("md_kept") : this.#env.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'md_kept'").length > 0;
    this.#mdKeptEver = this.#mdKept;
  }

  onRollback(): void {
    this.#keptOf.clear();
    // (what was counted in it is not either)
    this.#logsCounted.clear();
    this.#mdSize = null;
    this.#mdEvicting = false;
  }

  forgetStation(station: string): void {
    if (this.#filesKept) {
      this.#env.sql.run("DELETE FROM file_kept WHERE station = ?", [station]);
      for (const of of [...this.#keptOf.keys()]) if (of.startsWith(`${station}\u0001`)) this.#keptOf.delete(of);
    }
    if (this.#mdKept) {
      this.#env.sql.run("DELETE FROM md_kept WHERE station = ?", [station]);
      this.#mdSize = null;
      this.#mdEvicting = false;
    }
  }

  // ── what chats show small (thumbnails, posters) ──

  /// What a chat shows small, as kept here (`kind`: thumb, poster): its type and bytes (base64), noted as shown `at`;
  /// null when it is not kept.
  keptFile(station: string, session: string, name: string, kind: string, at: number): { type: string; bytes: string } | null {
    if (!this.#filesKept) return null;
    let r: SqlRow | undefined;
    try {
      r = this.#env.sql.all("SELECT type, used, bytes FROM file_kept WHERE station = ? AND session = ? AND name = ? AND kind = ?", [station, session, name, kind])[0];
    } catch {
      // Not made after all (the write that made it could not be kept): made again with the next one kept.
      this.#filesKept = false;
      this.#keptOf.clear();
      return null;
    }
    if (r === undefined) return null;
    if (at - Number(r[1]) >= FILE_SHOWN_EVERY) this.#env.write(() => this.#env.sql.run("UPDATE file_kept SET used = ? WHERE station = ? AND session = ? AND name = ? AND kind = ?", [at, station, session, name, kind]));
    return { type: String(r[0]), bytes: String(r[2]) };
  }

  /// Whether what a chat shows small is kept here (`kind`: thumb, poster), not noting it as shown.
  hasKeptFile(station: string, session: string, name: string, kind: string): boolean {
    if (!this.#filesKept) return false;
    const of = `${station}\u0001${session}`;
    let names = this.#keptOf.get(of);
    if (names === undefined) {
      try {
        names = new Set(this.#env.sql.all("SELECT name, kind FROM file_kept WHERE station = ? AND session = ?", [station, session]).map((r) => `${String(r[0])}\u0001${String(r[1])}`));
      } catch {
        return false;
      }
      if (this.#keptOf.size >= KEPT_OF_MOST) this.#keptOf.delete(this.#keptOf.keys().next().value!);
      this.#keptOf.set(of, names);
    }
    return names.has(`${name}\u0001${kind}`);
  }

  /// `#keptOf` told of a row of `file_kept` put (`kept`) or deleted, where its session's are held.
  #keptFileTold(station: unknown, session: unknown, name: unknown, kind: unknown, kept: boolean): void {
    const names = this.#keptOf.get(`${String(station)}\u0001${String(session)}`);
    if (names === undefined) return;
    if (kept) names.add(`${String(name)}\u0001${String(kind)}`);
    else names.delete(`${String(name)}\u0001${String(kind)}`);
  }

  dropKeptFile(station: string, session: string, name: string, kind: string): void {
    if (this.#env.readOnly || !this.#filesKept) return;
    this.#env.write(() => this.#dropFile(station, session, name, kind));
  }

  #dropFile(station: SqlValue, session: SqlValue, name: SqlValue, kind: SqlValue): void {
    this.#env.sql.run("DELETE FROM file_kept WHERE station = ? AND session = ? AND name = ? AND kind = ?", [station, session, name, kind]);
    this.#keptFileTold(station, session, name, kind, false);
  }

  /// Keeps what a chat shows small as its station sent it; past FILES_KEPT, the least lately shown go.
  keepFile(station: string, session: string, name: string, kind: string, type: string, bytes: string, at: number): void {
    if (this.#env.readOnly || bytes.length > FILE_KEPT_MOST) return;
    this.#env.write(() => {
      if (!this.#filesKept) {
        ensureFilesKept(this.#env.sql);
        this.#filesKept = true;
      }
      this.#env.sql.run("INSERT OR REPLACE INTO file_kept (station, session, name, kind, type, size, used, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [station, session, name, kind, type, bytes.length, at, bytes]);
      this.#keptFileTold(station, session, name, kind, true);
      let total = Number(this.#env.sql.all("SELECT coalesce(sum(size), 0) FROM file_kept")[0]?.[0] ?? 0);
      if (total <= FILES_KEPT) return;
      for (const r of this.#env.sql.all("SELECT station, session, name, kind, size FROM file_kept ORDER BY used")) {
        if (total <= FILES_KEPT * FILES_KEPT_TO) break;
        this.#dropFile(r[0], r[1], r[2], r[3]);
        total -= Number(r[4] ?? 0);
      }
    });
  }

  // ── the trees of what agents said (markdown.ts) ──

  /// Whether the tree of the text keyed `key` is kept here.
  hasMd(station: string, key: string): boolean {
    if (!this.#mdKept) return false;
    try {
      return this.#env.sql.all("SELECT 1 FROM md_kept WHERE station = ? AND key = ?", [station, key]).length > 0;
    } catch {
      this.#mdKept = false;
      return false;
    }
  }

  /// Which of the texts keyed `keys` are kept here, in one statement for each MD_MANY of them: read-only, without
  /// pulling the kept JSON trees into memory.
  hasMdMany(station: string, keys: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (!this.#mdKept || keys.length === 0) return out;
    const unique = [...new Set(keys)];
    try {
      for (let i = 0; i < unique.length; i += MD_MANY) {
        const some = unique.slice(i, i + MD_MANY);
        const rows = this.#env.sql.all("SELECT m.key FROM json_each(?) AS k CROSS JOIN md_kept AS m WHERE m.station = ? AND m.key = k.value", [JSON.stringify(some), station]);
        for (const r of rows) out.add(String(r[0]));
      }
    } catch {
      this.#mdKept = false;
      return new Set();
    }
    return out;
  }

  /// Owners with cached trees from an older reading, in bounded pages, so updating them does not hold up the app.
  oldMdOwners(reading: number, after: { station: string; of: string }): { station: string; of: string }[] {
    if (!this.#mdKept) return [];
    return this.#env.sql.all(
      `SELECT station, of FROM md_kept
       WHERE (station > ? OR (station = ? AND of > ?))
         AND CAST(substr(key, 1, instr(key, '.') - 1) AS INTEGER) < ?
       GROUP BY station, of ORDER BY station, of LIMIT 20`,
      [after.station, after.station, after.of, reading],
    ).map((r) => ({ station: String(r[0]), of: String(r[1]) }));
  }

  /// The keys of an owner's trees from an older reading, read once as its sources are first looked through: each page
  /// takes off those of the texts it held, and the owner is left once none remain (md-ahead.ts `#upgrade`).
  oldMdKeys(station: string, of: string, reading: number): Set<string> {
    if (!this.#mdKept) return new Set();
    return new Set(this.#env.sql.all("SELECT key FROM md_kept WHERE station = ? AND of = ? AND CAST(substr(key, 1, instr(key, '.') - 1) AS INTEGER) < ?", [station, of, reading]).map((r) => String(r[0])));
  }

  /// A bounded page of a cached tree owner's source entries, newest first. Sequence numbers need not be contiguous.
  mdSourcePage(station: string, of: string, before: number): { n: number; json: unknown }[] {
    const thread = of.startsWith("t:") ? Number(of.slice(2)) : null;
    const session = of.startsWith("s:") ? of.slice(2) : null;
    if (thread !== null && Number.isSafeInteger(thread)) {
      return this.#env.sql.all("SELECT n, json FROM entry WHERE station = ? AND thread = ? AND n < ? ORDER BY n DESC LIMIT 50", [station, thread, before]).map((r) => ({ n: Number(r[0]), json: parse(r[1]) }));
    }
    if (session !== null) {
      return this.#env.sql.all("SELECT i, json FROM transcript WHERE station = ? AND session = ? AND i < ? ORDER BY i DESC LIMIT 50", [station, session, before]).map((r) => ({ n: Number(r[0]), json: parse(r[1]) }));
    }
    return [];
  }

  /// The tree of the text keyed `key` (its JSON) and when it was last noted shown; null when it is not kept. Reads only:
  /// noting it shown again is the caller's to write later (`flushMd`), never on the path that shows it.
  keptMd(station: string, key: string): { used: number; json: string } | null {
    if (!this.#mdKept) return null;
    let r: SqlRow | undefined;
    try {
      r = this.#env.sql.all("SELECT used, json FROM md_kept WHERE station = ? AND key = ?", [station, key])[0];
    } catch {
      // Not made after all (the write that made it could not be kept): made again with the next one kept.
      this.#mdKept = false;
      return null;
    }
    return r === undefined ? null : { used: Number(r[0]), json: String(r[1]) };
  }

  /// The trees of the texts keyed `keys` that are kept, in one statement for each MD_MANY of them: what a chat's page
  /// shows read at once as it is drawn (views.ts `drawn`), not one statement a reply. Reads only.
  keptMdMany(station: string, keys: readonly string[]): Map<string, { used: number; json: string }> {
    const out = new Map<string, { used: number; json: string }>();
    if (!this.#mdKept || keys.length === 0) return out;
    const unique = [...new Set(keys)];
    try {
      for (let i = 0; i < unique.length; i += MD_MANY) {
        const some = unique.slice(i, i + MD_MANY);
        const rows = this.#env.sql.all("SELECT m.key, m.used, m.json FROM json_each(?) AS k CROSS JOIN md_kept AS m WHERE m.station = ? AND m.key = k.value", [JSON.stringify(some), station]);
        for (const r of rows) out.set(String(r[0]), { used: Number(r[1]), json: String(r[2]) });
      }
    } catch {
      this.#mdKept = false;
      return new Map();
    }
    return out;
  }

  /// Keeps the tree of the text keyed `key`, read for `of` (a chat, `t:<thread>`; an agent, `s:<session>`); past
  /// MD_KEPT, the least lately shown go.
  keepMd(station: string, of: string, key: string, json: string, at: number, replaces?: string): void {
    this.flushMd(station, [{ of, key, json, at, ...(replaces === undefined ? {} : { replaces }) }], []);
  }

  /// Whether `md_kept` still has cooperative eviction pages left to run in subsequent turns.
  mdEvicting(): boolean {
    return this.#mdEvicting;
  }

  /// What was read and shown of a station's trees since the last flush, written in one transaction: the trees read
  /// (`puts`, each in place of the one it `replaces`), those shown again (`touches`: when, for MD_SHOWN_EVERY's
  /// order of what goes past MD_KEPT); past MD_KEPT, evicts at most one bounded page (`MD_EVICT_PAGE`) per turn
  /// when `allowEvict` is true and returns whether further cooperative eviction turns remain.
  flushMd(station: string, puts: readonly MdPut[], touches: readonly { key: string; at: number }[], allowEvict = true): boolean {
    if (this.#env.readOnly || this.#env.full() || this.#env.failed()) {
      this.#mdEvicting = false;
      return false;
    }
    const doEvict = allowEvict && this.#mdEvicting;
    if (puts.length === 0 && touches.length === 0 && !doEvict) return false;
    let completed = false;
    this.#env.write(() => {
      if (!this.#mdKept && (puts.length > 0 || touches.length > 0)) {
        ensureMdKept(this.#env.sql, this.#logBytes, !this.#mdKeptEver);
        this.#mdKept = true;
        this.#mdKeptEver = true;
      }
      const put = new Set(puts.map((p) => p.key));
      for (const t of touches) if (!put.has(t.key)) this.#env.sql.run("UPDATE md_kept SET used = ? WHERE station = ? AND key = ?", [t.at, station, t.key]);
      if (puts.length === 0 && !doEvict) {
        completed = true;
        return;
      }
      // (what all of them take, counted once and then kept count of: a tree is kept with each reply read)
      // (of their counts where every station's are kept, `log_bytes`: a row a chat or agent, not every tree read whole)
      this.#mdSize ??= Number(this.#env.sql.all(this.#mdCounted() ? "SELECT coalesce(sum(bytes), 0) FROM log_bytes WHERE tbl = 'md_kept'" : "SELECT coalesce(sum(size), 0) FROM md_kept")[0]?.[0] ?? 0);
      // (the sizes of what is put and what it replaces, read at once, a statement for each MD_MANY of them; then kept
      // as each put and drop moves them, never one statement a tree)
      const asked = new Set<string>();
      for (const p of puts) {
        asked.add(p.key);
        if (p.replaces !== undefined && p.replaces !== p.key) asked.add(p.replaces);
      }
      const keys = [...asked];
      const sizes = new Map<string, number>();
      for (let i = 0; i < keys.length; i += MD_MANY) {
        for (const r of this.#env.sql.all(MD_SIZES, [JSON.stringify(keys.slice(i, i + MD_MANY)), station])) sizes.set(String(r[0]), Number(r[1] ?? 0));
      }
      for (const p of puts) {
        const was = sizes.get(p.key) ?? 0;
        if (p.replaces !== undefined && p.replaces !== p.key) {
          const old = sizes.get(p.replaces) ?? 0;
          this.#env.sql.run("DELETE FROM md_kept WHERE station = ? AND key = ?", [station, p.replaces]);
          sizes.delete(p.replaces);
          this.#mdSize -= old;
        }
        this.#env.sql.run("INSERT OR REPLACE INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, ?, ?, ?, ?)", [station, p.key, p.of, p.json.length, p.at, p.json]);
        sizes.set(p.key, p.json.length);
        this.#mdSize += p.json.length - was;
      }
      if (this.#mdSize > MD_KEPT) this.#mdEvicting = true;
      if (allowEvict && this.#mdEvicting) {
        const target = MD_KEPT * MD_KEPT_TO;
        if (this.#mdSize <= target) {
          this.#mdEvicting = false;
        } else {
          const rows = this.#env.sql.all("SELECT station, key, size FROM md_kept WHERE used >= -9007199254740991 ORDER BY used, station, key LIMIT ?", [MD_EVICT_PAGE]);
          const byStation = new Map<string, string[]>();
          let evicted = 0;
          for (const r of rows) {
            if (this.#mdSize <= target) break;
            const evSt = String(r[0]);
            const evKey = String(r[1]);
            this.#mdSize -= Number(r[2] ?? 0);
            evicted += 1;
            let ks = byStation.get(evSt);
            if (ks === undefined) {
              ks = [];
              byStation.set(evSt, ks);
            }
            ks.push(evKey);
          }
          for (const [evSt, keys] of byStation) {
            for (let off = 0; off < keys.length; off += 200) {
              const chunk = keys.slice(off, off + 200);
              const ph = chunk.map(() => "?").join(", ");
              this.#env.sql.run(`DELETE FROM md_kept WHERE station = ? AND key IN (${ph})`, [evSt, ...chunk]);
            }
          }
          if (this.#mdSize <= target || rows.length < MD_EVICT_PAGE || evicted === 0) {
            this.#mdEvicting = false;
          }
        }
      }
      completed = true;
    });
    if (!completed || this.#env.full() || this.#env.failed()) {
      this.#mdSize = null;
      this.#mdEvicting = false;
      return false;
    }
    return this.#mdEvicting;
  }

  // ── cache usage and per-chat eviction ──

  /// Whether any log is left to count (`countLogsStep`): none where the counts are not kept (a database a newer core
  /// wrote) or cannot be written (no room, a write of this burst that failed).
  logsToCount(): boolean {
    if (!this.#logBytes || this.#env.readOnly || this.#env.full() || this.#env.failed()) return false;
    for (const [table] of LOG_CURSOR_TABLES) {
      if (this.#logsCounted.has(table) || (table === MD_COUNTED && !this.#mdKept)) continue;
      if (this.#env.sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = ? AND station = ''", [table]).length > 0) this.#logsCounted.add(table);
      else return true;
    }
    return false;
  }

  /// Whether the logs' counts are yet to be made again once (schema.ts `recountLogs`): never where they are not kept or
  /// cannot be written, as `logsToCount`.
  logsToRecount(): boolean {
    if (!this.#logBytes || this.#env.readOnly || this.#env.full() || this.#env.failed()) return false;
    return logsToRecount(this.#env.sql);
  }

  /// The logs' counts made again once (schema.ts `recountLogs`), in a step of the caller's own (account.ts
  /// `logRecountTask`): what this core knew counted known no more.
  recountLogs(): void {
    recountLogs(this.#env.sql);
    this.#logsCounted.clear();
    this.#transcripts = undefined;
  }

  forgetMdCount(): void {
    this.#logsCounted.delete(MD_COUNTED);
  }

  /// One step of counting the logs not counted yet (schema.ts ensureLogBytes: each station's of a table, once), in a
  /// step of the caller's own (account.ts `logBytesTask`): at most `rows` rows of one station's log, after the last it
  /// counted (`pc_log_count`), by the primary key; a station counted whole (`log_bytes_done`) once its last row is,
  /// every station's once all are (`''`). The rows before the cursor are kept counted meanwhile by the cursor's
  /// triggers (schema.ts `logCountCursorTriggers`), made only while a station takes more than one step. Answers whether
  /// any step is left. 1:1 with pion/client-core store's transcript_room.pion `count_logs_step`.
  countLogsStep(rows: number): boolean {
    const sql = this.#env.sql;
    const limit = Math.max(1, Math.floor(rows));
    for (const [table, key, num] of LOG_CURSOR_TABLES) {
      // (the trees where none is kept yet: none to count, and those kept from now on counted as they are kept)
      if (this.#logsCounted.has(table) || (table === MD_COUNTED && !this.#mdKept)) continue;
      if (sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = ? AND station = ''", [table]).length > 0) {
        this.#logsCounted.add(table);
        continue;
      }
      const cursorMade = sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pc_log_count'").length > 0;
      // (a station counted in parts: taken up after its last row counted; one the other core counted whole since, or
      // gone, let go of)
      let at: [string, SqlValue, SqlValue] | null = null;
      if (cursorMade) {
        const c = sql.all("SELECT c.station, c.k, c.n, EXISTS (SELECT 1 FROM log_bytes_done d WHERE d.tbl = c.tbl AND d.station IN ('', c.station)) FROM pc_log_count c WHERE c.tbl = ?", [table])[0];
        if (c !== undefined) {
          if (Number(c[3]) !== 0) {
            dropLogCountCursor(sql, table);
            return true;
          }
          at = [String(c[0]), c[1]!, c[2]!];
        }
      }
      let station: string;
      if (at !== null) station = at[0];
      else {
        // (each station of the table not counted yet, seeking to the next in its key: DISTINCT would walk every row)
        const next = sql.all(
          `WITH RECURSIVE s(station) AS (SELECT min(station) FROM ${table} UNION ALL SELECT (SELECT min(t.station) FROM ${table} t WHERE t.station > s.station) FROM s WHERE s.station IS NOT NULL) SELECT station FROM s WHERE station IS NOT NULL AND NOT EXISTS (SELECT 1 FROM log_bytes_done d WHERE d.tbl = ? AND d.station IN ('', s.station)) LIMIT 1`,
          [table],
        )[0];
        if (next === undefined) {
          // (every station of the table counted: from now on all of them are; a count of one not counted goes)
          sql.run("DELETE FROM log_bytes WHERE tbl = ?1 AND NOT EXISTS (SELECT 1 FROM log_bytes_done d WHERE d.tbl = ?1 AND d.station IN ('', log_bytes.station))", [table]);
          sql.run("INSERT OR IGNORE INTO log_bytes_done (tbl, station) VALUES (?, '')", [table]);
          sql.run("DELETE FROM log_bytes_done WHERE tbl = ? AND station <> ''", [table]);
          this.#logsCounted.add(table);
          return true;
        }
        station = String(next[0]);
        // (a station begun: what was counted of it before goes, to be counted anew)
        sql.run("DELETE FROM log_bytes WHERE tbl = ? AND station = ?", [table, station]);
      }
      const got =
        at === null
          ? sql.all(`SELECT ${key}, ${num}, ${logSize(table)} FROM ${table} WHERE station = ? ORDER BY ${key}, ${num} LIMIT ?`, [station, limit])
          : sql.all(`SELECT ${key}, ${num}, ${logSize(table)} FROM ${table} WHERE station = ? AND (${key}, ${num}) > (?, ?) ORDER BY ${key}, ${num} LIMIT ?`, [station, at[1], at[2], limit]);
      // (each log's rows next to each other, in the key's order: one count put a log)
      for (let i = 0; i < got.length; ) {
        const id = got[i]![0];
        let bytes = 0;
        for (; i < got.length && got[i]![0] === id; i++) bytes += Number(got[i]![2] ?? 0);
        if (bytes !== 0) sql.run("INSERT INTO log_bytes (tbl, station, id, bytes) VALUES (?, ?, ?, ?) ON CONFLICT (tbl, station, id) DO UPDATE SET bytes = bytes + excluded.bytes", [table, station, id!, bytes]);
      }
      if (got.length < limit) {
        // (its last row counted: the station whole, its cursor and triggers let go of)
        if (cursorMade) dropLogCountCursor(sql, table);
        sql.run("INSERT OR IGNORE INTO log_bytes_done (tbl, station) VALUES (?, ?)", [table, station]);
        return true;
      }
      const last = got[got.length - 1]!;
      if (!cursorMade) sql.exec(LOG_COUNT_CURSOR);
      sql.run("INSERT OR REPLACE INTO pc_log_count (tbl, station, k, n) VALUES (?, ?, ?, ?)", [table, station, last[0]!, last[1]!]);
      // (its triggers made with its first part, standing until it is whole)
      if (at === null) for (const [, statement] of logCountCursorTriggers(table)) sql.exec(statement);
      return true;
    }
    return false;
  }

  /// Whether every station's transcripts are counted in `log_bytes` (`countLogsStep`).
  transcriptsCounted(): boolean {
    if (!this.#logBytes || this.#env.readOnly) return false;
    if (!this.#logsCounted.has("transcript") && this.#env.sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = 'transcript' AND station = ''").length > 0) this.#logsCounted.add("transcript");
    return this.#logsCounted.has("transcript");
  }

  /// Whether every station's trees are counted in `log_bytes` (`countLogsStep`).
  #mdCounted(): boolean {
    if (!this.#logBytes || this.#env.readOnly) return false;
    if (!this.#logsCounted.has(MD_COUNTED) && this.#env.sql.all("SELECT 1 FROM log_bytes_done WHERE tbl = 'md_kept' AND station = ''").length > 0) this.#logsCounted.add(MD_COUNTED);
    return this.#logsCounted.has(MD_COUNTED);
  }

  /// What the agents' transcripts take, in characters of their JSON (`length(json)`, as `log_bytes` counts every log,
  /// `cacheUsage` and `md_kept` too: near enough their bytes), of their counts, never of their rows; null until every
  /// station's are counted (`countLogsStep`), or where they cannot be. Kept till anything is written (`invalidate`).
  transcriptsUsed(): number | null {
    if (this.#transcripts !== undefined) return this.#transcripts;
    if (!this.transcriptsCounted()) return null;
    this.#transcripts = Number(this.#env.sql.all("SELECT coalesce(sum(bytes), 0) FROM log_bytes WHERE tbl = 'transcript'")[0]?.[0] ?? 0);
    return this.#transcripts;
  }

  /// What one session's transcript takes, as `transcriptsUsed` counts it (0 where it is not counted), by its key.
  transcriptBytes(station: string, session: string): number {
    if (!this.transcriptsCounted()) return 0;
    return Number(this.#env.sql.all("SELECT bytes FROM log_bytes WHERE tbl = 'transcript' AND station = ? AND id = ?", [station, session])[0]?.[0] ?? 0);
  }

  /// Something was written or rolled back: what the transcripts take is counted again when next asked.
  invalidate(): void {
    this.#transcripts = undefined;
  }

  /// What this database keeps of each chat (a thread): its entries, its sessions' transcripts and what it shows small, in
  /// characters of their JSON (near enough their bytes), with its sessions and what of its row says what it is called
  /// (`view`: format.ts chatTitle's fields, null when no row is held); what a session has counted with its first
  /// thread. For the device's page of what it keeps (`cache.usage`), read a step at a time (`CacheUsageRead`). Its logs
  /// and trees are read of what they are counted at (`log_bytes`, counted first where they are not: `countLogsStep`),
  /// never of their rows.
  cacheUsageRead(): CacheUsageRead {
    return new CacheUsageRead(this.#env.sql, this.#logBytes, this.#filesKept);
  }

  /// `cacheUsageRead` read whole at once, each chat's title read with it (a test's, the parity driver's).
  cacheUsage(): CacheChat[] {
    const read = this.cacheUsageRead();
    while (!read.step()) continue;
    const chats = read.chats();
    for (let at = 0; at < chats.length; at += CACHE_TITLES_STEP) cacheTitles(this.#env.sql, chats, at, CACHE_TITLES_STEP);
    return chats;
  }

  /// Forgets what is kept of a chat: its entries, its sessions' transcripts and what it shows small (read again from its
  /// station when it is opened). What waits to be sent, drafts and the chat's row stay.
  forgetChat(station: string, thread: number): void {
    this.#env.write(() => {
      const sessions = this.#env.sql.all("SELECT session FROM thread_member WHERE station = ? AND thread = ?", [station, thread]).map((r) => r[0] as string);
      this.#logs.clearLogCache();
      this.#logs.forgetEntries(station, thread);
      for (const session of sessions) if (this.#env.sql.run("DELETE FROM transcript WHERE station = ? AND session = ?", [station, session]) > 0) this.#logs.tellLog("transcript", station, session);
      if (this.#filesKept) for (const session of sessions) {
        this.#env.sql.run("DELETE FROM file_kept WHERE station = ? AND session = ?", [station, session]);
        this.#keptOf.delete(`${station}\u0001${session}`);
      }
      if (this.#mdKept) {
        for (const of of [`t:${thread}`, ...sessions.map((s) => `s:${s}`)]) this.#env.sql.run("DELETE FROM md_kept WHERE station = ? AND of = ?", [station, of]);
        this.#mdSize = null;
        this.#mdEvicting = false;
      }
    });
  }

  /// What every chat keeps let go of (`clearAllKept`, committed): what was held of it let go, and each table `counted`
  /// counted whole (`log_bytes_done`'s `''`, as `countLogsStep` would find it).
  clearedAll(counted: readonly string[]): void {
    this.#keptOf.clear();
    this.#mdSize = null;
    this.#mdEvicting = false;
    this.#transcripts = undefined;
    for (const table of counted) this.#logsCounted.add(table);
  }
}

/// What `cache.clearAll` lets go of whole: every table what a chat keeps is in (`forgetChat`: its entries and letters,
/// its sessions' transcripts, what it shows small, the trees read for it) and those its triggers keep beside them (what
/// was said, `said`; its entries' things, `entry_thing`; their originals, `entry_preview`), each where it is. 1:1 with
/// pion/client-core store's cache_usage.pion `CLEARED_TABLES`.
export const CLEARED_TABLES: readonly string[] = ["entry", "letter", "transcript", "said", "entry_preview", "entry_thing", "file_kept", "md_kept"];
/// The tables of those counted in `log_bytes` (schema.ts `LOG_CURSOR_TABLES`): their counts go with them, and each is
/// counted whole once it is empty.
export const CLEARED_COUNTED: readonly string[] = ["entry", "transcript", "entry_preview", "md_kept"];
/// Every trigger on those tables this core or the Pion one makes, by its name: what keeps `said`, `entry_preview`,
/// `entry_thing` and the counts (schema.ts `ensureSaidOnOpen`, `previewTriggers`, entry-things.ts `entryThingTriggers`,
/// `logTriggers`, `mdKeptTriggers`), and what keeps a station counted in parts (`logCountCursorTriggers`). One of
/// another name (`md.copy`'s while it copies the trees, a newer core's) writes where nothing here knows: the tables are
/// then emptied with every trigger standing (`clearAllPlan`'s `whole` false). `test/cache-usage.test.ts` holds this to
/// the triggers an open makes.
export const CLEARED_TRIGGERS: ReadonlySet<string> = new Set([
  "said_put", "said_drop",
  "entry_preview_put", "entry_preview_set", "entry_preview_drop",
  "entry_thing_put", "entry_thing_set", "entry_thing_drop",
  ...CLEARED_COUNTED.flatMap((t) => ["was", "put", "set", "drop"].flatMap((s) => [`log_bytes_${t}_${s}`, `pc_log_count_${t}_${s}`])),
]);
/// What `cache.clearAll` writes beside the tables: the backfills of what is cleared (none left to fill), whose `meta`
/// cursors go (schema.ts `SAID_FILL_KEY`, entry-things.ts `ENTRY_THING_FILL_KEY`: absent is done).
export const CLEARED_FILLS: readonly string[] = ["entry_thing_fill", "said_fill"];

/// The statements that let go of every table `CLEARED_TABLES` names whole, in one transaction (`clearAllKept`): SQLite
/// empties a table a page at a time only where it has no trigger and the `DELETE` no `WHERE` (schema.ts
/// `resetLogCounts`), so each trigger on them is dropped first and made again after of its own text as `sqlite_master`
/// keeps it (nothing an open compares them with sees a change), but those counting a station in parts, which count
/// nothing once the tables are empty (their cursor goes, every table counted whole: `log_bytes_done`'s `''`). Where a
/// trigger on them is not one `CLEARED_TRIGGERS` knows (`whole` false), every table emptied with every trigger
/// standing, each row's run as it goes (slower, but what those triggers keep beside them kept level: `md.copy`'s copy,
/// the counts), nothing else written. `counted`: the tables counted whole after; `things`: whether `entry_thing` stands
/// with its triggers (none left to fill then, the index `entry.things` reads by let go of).
export function clearAllPlan(sql: Sql): { statements: string[]; counted: string[]; things: boolean; whole: boolean } {
  const tables = new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r[0])));
  const marks = CLEARED_TABLES.map(() => "?").join(", ");
  const triggers = sql.all(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN (${marks}) ORDER BY name`, [...CLEARED_TABLES]).map((r) => [String(r[0]), String(r[1])] as const);
  const emptied = CLEARED_TABLES.filter((t) => tables.has(t)).map((t) => `DELETE FROM ${t}`);
  if (triggers.some(([name]) => !CLEARED_TRIGGERS.has(name))) return { statements: emptied, counted: [], things: false, whole: false };
  const names = new Set(triggers.map(([name]) => name));
  const counts = CLEARED_COUNTED.map((t) => `'${t}'`).join(", ");
  const counted = CLEARED_COUNTED.filter((t) => tables.has(t) && names.has(`log_bytes_${t}_put`));
  const statements = [
    ...triggers.map(([name]) => `DROP TRIGGER "${name}"`),
    ...emptied,
    ...(tables.has("log_bytes") ? [`DELETE FROM log_bytes WHERE tbl IN (${counts})`] : []),
    ...(tables.has("pc_log_count") ? [`DELETE FROM pc_log_count WHERE tbl IN (${counts})`] : []),
    ...(tables.has("log_bytes_done") ? [`DELETE FROM log_bytes_done WHERE tbl IN (${counts})`, ...counted.map((t) => `INSERT INTO log_bytes_done (tbl, station) VALUES ('${t}', '')`)] : []),
    `DELETE FROM meta WHERE key IN (${CLEARED_FILLS.map((k) => `'${k}'`).join(", ")})`,
    ...triggers.filter(([name]) => !name.startsWith("pc_log_count_")).map(([, text]) => text),
  ];
  const things = tables.has("entry_thing") && ["entry_thing_put", "entry_thing_set", "entry_thing_drop"].every((n) => names.has(n));
  // (the index `entry.things` reads by till it is done: none left to fill once `entry_thing` stands, entry-things.ts)
  if (things) statements.push("DROP INDEX IF EXISTS entry_things");
  return { statements, counted: tables.has("log_bytes_done") ? counted : [], things, whole: true };
}

/// What every chat keeps let go of at once (`cache.clearAll`), in a transaction of its own (`BEGIN IMMEDIATE`, no burst
/// open: account.ts settles it first): `clearAllPlan`'s statements, all or none; an error where SQLite could not write
/// them, nothing of them kept.
export function clearAllKept(sql: Sql): { counted: string[]; things: boolean; whole: boolean } {
  const plan = clearAllPlan(sql);
  sql.exec("BEGIN IMMEDIATE");
  try {
    for (const s of plan.statements) sql.exec(s);
    sql.exec("COMMIT");
  } catch (e) {
    try {
      sql.exec("ROLLBACK");
    } catch {
      // SQLite ended it itself (a full disk does).
    }
    throw e;
  }
  return { counted: plan.counted, things: plan.things, whole: plan.whole };
}

/// A chat as the device's page of what it keeps counts it (`cacheUsage`).
export type CacheChat = { station: string; thread: number; view: J | null; sessions: string[]; bytes: number };

/// The most rows one step of `CacheUsageRead` reads, and the most chats one step of `cacheTitles` reads the titles of:
/// each a statement seeking by its table's primary key, so a step's work stays bounded (a few milliseconds of a
/// phone's) however many chats a database keeps. 1:1 with pion/client-core store's cache_usage.pion.
export const CACHE_ROWS_STEP = 1024;
export const CACHE_TITLES_STEP = 32;
/// The chats `cache.usage` answers with their titles where it is not told how many: those the device's page of what it
/// keeps shows until all are asked for (pion/app settings' `kept_first`).
export const CACHE_FIRST = 8;

/// What a database keeps of each chat (`cacheUsage`), read a step at a time (`step`, till it says it is done): the
/// counts (`log_bytes`), the sessions of each chat (`thread_member`) and what each session shows small (`file_kept`),
/// each read by its primary key a page at a time after the last row read. Each row is read once: one written meanwhile
/// is counted where the read has not passed it yet, and the next read counts the rest (what it keeps is as it is asked,
/// near enough); on a database nothing writes, what reading all of it at once says. The chats keep the order they
/// came in: those of a thread's entries counted, then those of a session, of a session's transcript, of what it shows
/// small, of the trees read for them.
export class CacheUsageRead {
  readonly #sql: Sql;
  readonly #files: boolean;
  #phase: 0 | 1 | 2 | 3;
  /// The last row read of the table read now (its primary key), none before its first.
  #at: SqlValue[] | null = null;
  readonly #out = new Map<string, CacheChat>();
  readonly #firstThread = new Map<string, number>();
  /// What sessions' transcripts and trees take, as counted: told to their chats once the chats' sessions are read.
  readonly #transcripts: [string, string, number][] = [];
  readonly #trees: [string, string, number][] = [];
  /// The session whose files are summed now (`station␀session`), and what they take so far.
  #filesOf: string | null = null;
  #filesSum = 0;

  constructor(sql: Sql, logBytes: boolean, filesKept: boolean) {
    this.#sql = sql;
    this.#files = filesKept;
    // (never of the rows: where the counts are not kept, what is counted of it: nothing)
    this.#phase = logBytes ? 0 : 1;
  }

  #of(station: string, thread: number): CacheChat {
    const k = `${station}\0${thread}`;
    let row = this.#out.get(k);
    if (row === undefined) this.#out.set(k, (row = { station, thread, view: null, sessions: [], bytes: 0 }));
    return row;
  }

  /// One page read: whether all of it is.
  step(): boolean {
    const sql = this.#sql;
    const at = this.#at;
    if (this.#phase === 0) {
      const rows = at === null
        ? sql.all("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id LIMIT ?", [CACHE_ROWS_STEP])
        : sql.all("SELECT tbl, station, id, bytes FROM log_bytes WHERE (tbl, station, id) > (?, ?, ?) ORDER BY tbl, station, id LIMIT ?", [...at, CACHE_ROWS_STEP]);
      for (const r of rows) {
        if (r[0] === "entry" || r[0] === "entry_preview") this.#of(r[1] as string, Number(r[2])).bytes += Number(r[3] ?? 0);
        else if (r[0] === "transcript") this.#transcripts.push([r[1] as string, String(r[2]), Number(r[3] ?? 0)]);
        else if (r[0] === MD_COUNTED) this.#trees.push([r[1] as string, String(r[2]), Number(r[3] ?? 0)]);
      }
      return this.#next(rows, 3, 1);
    }
    if (this.#phase === 1) {
      const rows = at === null
        ? sql.all("SELECT station, session, thread FROM thread_member ORDER BY station, session, thread LIMIT ?", [CACHE_ROWS_STEP])
        : sql.all("SELECT station, session, thread FROM thread_member WHERE (station, session, thread) > (?, ?, ?) ORDER BY station, session, thread LIMIT ?", [...at, CACHE_ROWS_STEP]);
      for (const r of rows) {
        const [station, session, thread] = [r[0] as string, r[1] as string, r[2] as number];
        this.#of(station, thread).sessions.push(session);
        if (!this.#firstThread.has(`${station}\0${session}`)) this.#firstThread.set(`${station}\0${session}`, thread);
      }
      if (rows.length === CACHE_ROWS_STEP) return this.#next(rows, 3, 1);
      for (const [station, session, bytes] of this.#transcripts) {
        const thread = this.#firstThread.get(`${station}\0${session}`);
        if (thread !== undefined) this.#of(station, thread).bytes += bytes;
      }
      return this.#next(rows, 3, this.#files ? 2 : 3);
    }
    if (this.#phase === 2) {
      const rows = at === null
        ? sql.all("SELECT station, session, name, kind, size FROM file_kept ORDER BY station, session, name, kind LIMIT ?", [CACHE_ROWS_STEP])
        : sql.all("SELECT station, session, name, kind, size FROM file_kept WHERE (station, session, name, kind) > (?, ?, ?, ?) ORDER BY station, session, name, kind LIMIT ?", [...at, CACHE_ROWS_STEP]);
      for (const r of rows) {
        const of = `${r[0] as string}\0${r[1] as string}`;
        if (of !== this.#filesOf) this.#filesTold();
        this.#filesOf = of;
        this.#filesSum += Number(r[4] ?? 0);
      }
      if (rows.length < CACHE_ROWS_STEP) this.#filesTold();
      return this.#next(rows, 4, 3);
    }
    return true;
  }

  /// What the session summed now keeps of the files it shows small told to its first chat.
  #filesTold(): void {
    if (this.#filesOf !== null) {
      const thread = this.#firstThread.get(this.#filesOf);
      const [station] = this.#filesOf.split("\0");
      if (thread !== undefined) this.#of(station!, thread).bytes += this.#filesSum;
    }
    this.#filesOf = null;
    this.#filesSum = 0;
  }

  /// After a page of `keys` columns of primary key: the next page after its last row, or the next table where it was the
  /// last (`then`); whether all is read.
  #next(rows: SqlRow[], keys: number, then: 0 | 1 | 2 | 3): boolean {
    if (rows.length === CACHE_ROWS_STEP) {
      this.#at = rows[rows.length - 1]!.slice(0, keys);
      return false;
    }
    this.#at = null;
    this.#phase = then;
    if (then !== 3) return false;
    // (the trees last, each told to its chat, or to its session's first: as they were read of `md_kept`)
    for (const [station, at, bytes] of this.#trees) {
      const thread = at.startsWith("t:") ? Number(at.slice(2)) : this.#firstThread.get(`${station}\0${at.slice(2)}`);
      if (thread !== undefined && Number.isInteger(thread)) this.#of(station, thread).bytes += bytes;
    }
    this.#trees.length = 0;
    return true;
  }

  /// The chats keeping anything, in the order they came in (their titles not read: `cacheTitles`).
  chats(): CacheChat[] {
    return [...this.#out.values()].filter((r) => r.bytes > 0);
  }
}

/// The titles of `chats[from, from + most)` read (`view`): each row's fields its title is made of, by SQLite, in one
/// statement, its record parsed once (neither a statement nor a whole row parsed here a chat).
export function cacheTitles(sql: Sql, chats: readonly CacheChat[], from: number, most: number): void {
  const some = chats.slice(from, from + most);
  if (some.length === 0) return;
  const by = new Map(some.map((c) => [`${c.station}\0${c.thread}`, c]));
  const rows = sql.all(
    `SELECT t.station, t.id, json_type(t.json), json_extract(t.json, ${TITLED.map((k) => `'$.${k}'`).join(", ")})
     FROM json_each(?) AS k JOIN thread AS t ON t.station = k.value ->> 0 AND t.id = k.value ->> 1`,
    [JSON.stringify(some.map((c) => [c.station, c.thread]))],
  );
  // (each a text, or not there: what is not a text is nothing to chatTitle; a record that is JSON's null, none)
  for (const r of rows) {
    const chat = by.get(`${r[0] as string}\0${r[1] as number}`);
    if (chat === undefined || r[2] === "null") continue;
    const values = JSON.parse(String(r[3])) as unknown[];
    const view: Record<string, string> = {};
    TITLED.forEach((k, i) => {
      const v = values[i];
      if (typeof v === "string") view[k] = v;
    });
    chat.view = view;
  }
}
