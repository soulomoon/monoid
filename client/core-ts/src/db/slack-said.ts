// Slack messages extracted from session transcripts (`slack_said`) and per-station user names (`slack_who`) (account.ts).
import { epochMs } from "../activity.ts";
import { MAX_SAID_AT, readItem, type Said } from "../elsewhere.ts";
import type { SqlRow, SqlValue } from "../host.ts";
import { equal } from "../util.ts";
import { type DbEnv, HEARD, type J, K, parse, slackId } from "./collection.ts";
import { SLACK_FILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE, SLACK_SAID_BOT_BACKFILL_KEY, SLACK_WHO_FILL_KEY, type SchemaSnapshot, ensureSlackSaidOnOpen, ensureSlackWho } from "./schema.ts";

export type SlackSaidRange = { own?: string | null; minAt?: number | null; maxAt?: number | null };

const EMPTY_SAID: readonly Said[] = Object.freeze([]);
const SAID_CACHE_MOST = 64;
type SaidCacheEntry = {
  own: string | null;
  minAt: number | null;
  maxAt: number | null;
  rows: readonly Said[];
  lastSub?: { minAt: number | null; maxAt: number | null; rows: readonly Said[] };
};

export class SlackSaidStore {
  readonly #env: DbEnv;
  #slackSaidMade: boolean | undefined;
  #slackSaidHasBot: boolean | undefined;
  /// Whether `slack_who` is there (made as the database opens).
  #slackWhoMade = false;
  #fillingSaid = false;
  #slackNames = new Map<string, [string, string][]>();
  #slackNamesStale = new Set<string>();
  /// Bounded LRU of the last `slack_said` window read per `(station, session)`, reused across chat streaming ticks
  /// and monotonic window slides (`minAt` advancing / `maxAt` tightening) until `slack_said` changes for that session.
  #saidCache = new Map<string, SaidCacheEntry>();

  constructor(env: DbEnv) {
    this.#env = env;
  }

  open(
    snapshot?: SchemaSnapshot,
    botBackfillDone?: boolean,
  ): { deferAtIndex: boolean; deferUserIndex: boolean; backfillBot: boolean; fillSaid: boolean; fillWho: boolean; backfillIdentity: boolean } {
    const sql = this.#env.sql;
    try {
      const { fillNow, deferAtIndex, backfillBot, backfillIdentity } = ensureSlackSaidOnOpen(sql, snapshot, botBackfillDone);
      this.#slackSaidMade = true;
      this.#slackSaidHasBot = true;
      let who = false;
      const deferUser: string[] = [];
      try {
        who = ensureSlackWho(sql, snapshot, deferUser);
        this.#slackWhoMade = true;
      } catch {
        // No room to make it: who was heard is read of slack_said, as before it was.
        this.#slackWhoMade = false;
      }
      let fillSaid = false;
      let fillWho = false;
      if (fillNow) {
        if (sql.all("SELECT 1 FROM transcript WHERE station >= '' LIMIT 1").length === 0) {
          sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_SAID_BOT_BACKFILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE]);
        } else {
          sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [SLACK_FILL_KEY]);
          fillSaid = true;
        }
      }
      if (this.#slackWhoMade && (fillNow || who)) {
        if (
          fillSaid ||
          sql.all("SELECT 1 FROM slack_said WHERE station >= '' LIMIT 1").length > 0 ||
          (fillNow && !who && sql.all("SELECT 1 FROM slack_who WHERE station >= '' LIMIT 1").length > 0)
        ) {
          sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [SLACK_WHO_FILL_KEY]);
          fillWho = true;
        }
      }
      return { deferAtIndex, deferUserIndex: deferUser.length > 0, backfillBot, fillSaid, fillWho, backfillIdentity };
    } catch {
      // No room to make it: what agents said in Slack is not shown in their chats this time.
      return { deferAtIndex: false, deferUserIndex: false, backfillBot: false, fillSaid: false, fillWho: false, backfillIdentity: false };
    }
  }

  /// One paginated step of `slack.fill` (E3 ②): pages `transcript` by PK `(station, session, i)` using a durable
  /// JSON cursor in `meta['slack_fill']`.
  fillSaidStep(limit: number): { more: boolean; changed: [string, string][] } {
    if (!this.hasSlackSaid()) return { more: false, changed: [] };
    const sql = this.#env.sql;
    const n = Math.max(1, limit);
    const row = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SLACK_FILL_KEY]);
    if (row.length === 0) return { more: false, changed: [] };
    const raw = String(row[0]![0]);
    let cursor: [string, string, number] | null = null;
    if (raw !== "1" && raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === "string" && typeof parsed[1] === "string" && typeof parsed[2] === "number") {
          cursor = [parsed[0], parsed[1], parsed[2]];
        }
      } catch {
        cursor = null;
      }
    }
    const page = cursor === null
      ? sql.all("SELECT station, session, i, json FROM transcript WHERE station >= '' ORDER BY station, session, i LIMIT ?", [n])
      : sql.all(
          "SELECT station, session, i, json FROM transcript WHERE (station, session, i) > (?, ?, ?) ORDER BY station, session, i LIMIT ?",
          [cursor[0], cursor[1], cursor[2], n],
        );
    if (page.length === 0) {
      sql.run("DELETE FROM meta WHERE key = ?", [SLACK_FILL_KEY]);
      sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_SAID_BOT_BACKFILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE]);
      return { more: false, changed: [] };
    }
    const bySession = new Map<string, { station: string; session: string; items: [number, J][] }>();
    for (const r of page) {
      const station = String(r[0]);
      const session = String(r[1]);
      const key = `${station}\u0000${session}`;
      let group = bySession.get(key);
      if (group === undefined) {
        group = { station, session, items: [] };
        bySession.set(key, group);
      }
      group.items.push([r[2] as number, parse(r[3])]);
    }
    const changed: [string, string][] = [];
    this.#fillingSaid = true;
    try {
      for (const g of bySession.values()) {
        if (this.readSlackSaid(g.station, g.session, g.items)) changed.push([g.station, g.session]);
      }
    } finally {
      this.#fillingSaid = false;
    }
    if (page.length < n) {
      sql.run("DELETE FROM meta WHERE key = ?", [SLACK_FILL_KEY]);
      sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_SAID_BOT_BACKFILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE]);
      return { more: false, changed };
    }
    const last = page[page.length - 1]!;
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_FILL_KEY, JSON.stringify([String(last[0]), String(last[1]), Number(last[2])])]);
    return { more: true, changed };
  }

  /// One paginated step of `slack.who` (E3 ②): pages `slack_said` by PK `(station, session, i, k)` using a durable
  /// JSON cursor in `meta['slack_who_fill']`.
  fillWhoStep(limit: number): boolean {
    if (!this.#slackWhoMade) return false;
    const sql = this.#env.sql;
    const n = Math.max(1, limit);
    const row = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SLACK_WHO_FILL_KEY]);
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
    if (raw === "1") {
      sql.run("DELETE FROM slack_who");
      this.#slackNames.clear();
    }
    const page = cursor === null
      ? sql.all("SELECT station, session, i, k, out, user, who, at FROM slack_said WHERE station >= '' ORDER BY station, session, i, k LIMIT ?", [n])
      : sql.all(
          "SELECT station, session, i, k, out, user, who, at FROM slack_said WHERE (station, session, i, k) > (?, ?, ?, ?) ORDER BY station, session, i, k LIMIT ?",
          [cursor[0], cursor[1], cursor[2], cursor[3], n],
        );
    if (page.length === 0) {
      sql.run("DELETE FROM meta WHERE key = ?", [SLACK_WHO_FILL_KEY]);
      return false;
    }
    for (const r of page) {
      if (r[4] !== 0 || typeof r[5] !== "string" || typeof r[6] !== "string" || r[6] === "") continue;
      const station = String(r[0]);
      const user = slackId(r[5]);
      const who = r[6];
      const at = Number(r[7]);
      sql.run(
        `INSERT INTO slack_who (station, user, first, who, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (station, user) DO UPDATE SET
           first = min(slack_who.first, excluded.first),
           who = CASE WHEN excluded.at >= slack_who.at THEN excluded.who ELSE slack_who.who END,
           at = max(slack_who.at, excluded.at)`,
        [station, user, at, who, at],
      );
      this.#slackNames.delete(station);
    }
    if (page.length < n) {
      sql.run("DELETE FROM meta WHERE key = ?", [SLACK_WHO_FILL_KEY]);
      return false;
    }
    const last = page[page.length - 1]!;
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [
      SLACK_WHO_FILL_KEY,
      JSON.stringify([String(last[0]), String(last[1]), Number(last[2]), Number(last[3])]),
    ]);
    return true;
  }

  /// Processes one `(station, session)` of the resumable background `slack_said` `bot` / `group` / `comma` upgrade in a
  /// step of the caller's own (account.ts `#slackBotStep`; rolled back whole, `onRollback`). Uses O(log N) PK seeks on
  /// `transcript` (never `SELECT DISTINCT`) and SQL pre-filtering so unrelated tool outputs never cross SQLite into JS,
  /// persisting cursor progress in `meta`.
  backfillBotStep(): { status: "done" | "more"; changed: [string, string] | null } {
    if (!this.hasSlackSaid()) return { status: "done", changed: null };
    const sql = this.#env.sql;
    let rawCursor: SqlValue | undefined;
    try {
      rawCursor = sql.all("SELECT value FROM meta WHERE key = ? LIMIT 1", [SLACK_SAID_BOT_BACKFILL_KEY])[0]?.[0];
    } catch {
      return { status: "done", changed: null };
    }
    if (rawCursor === SLACK_SAID_BOT_BACKFILL_DONE) return { status: "done", changed: null };
    const cursor = typeof rawCursor === "string" ? rawCursor : "";
    let nextRow: SqlRow | undefined;
    if (cursor === "") {
      nextRow = sql.all("SELECT station, session FROM transcript WHERE station >= '' ORDER BY station, session LIMIT 1")[0];
    } else {
      let prev: unknown = null;
      try {
        prev = JSON.parse(cursor);
      } catch {
        prev = null;
      }
      if (Array.isArray(prev) && typeof prev[0] === "string" && typeof prev[1] === "string") {
        nextRow =
          sql.all("SELECT station, session FROM transcript WHERE station = ? AND session > ? ORDER BY station, session LIMIT 1", [prev[0], prev[1]])[0] ??
          sql.all("SELECT station, session FROM transcript WHERE station > ? ORDER BY station, session LIMIT 1", [prev[0]])[0];
      } else {
        nextRow = sql.all("SELECT station, session FROM transcript WHERE station >= '' ORDER BY station, session LIMIT 1")[0];
      }
    }
    if (nextRow === undefined) {
      sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_SAID_BOT_BACKFILL_KEY, SLACK_SAID_BOT_BACKFILL_DONE]);
      return { status: "done", changed: null };
    }
    const station = String(nextRow[0]);
    const session = String(nextRow[1]);
    let changed = false;
    const items = sql
      .all(
        "SELECT i, json FROM transcript WHERE station = ? AND session = ? AND instr(json, '<message ') > 0 AND json_valid(json) AND json_extract(json, '$.kind') = 'user' ORDER BY i",
        [station, session],
      )
      .map((r) => [r[0] as number, parse(r[1])] as [number, J]);
    if (items.length > 0) changed = this.readSlackSaid(station, session, items);
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [SLACK_SAID_BOT_BACKFILL_KEY, JSON.stringify([station, session])]);
    return { status: "more", changed: changed ? [station, session] : null };
  }

  onRollback(): void {
    this.#slackNames.clear();
    this.#saidCache.clear();
  }

  onSlackTold(station: string): void {
    // (slack_who, where it is kept, says when its names change: #heardWho)
    if (!this.#slackWhoMade) this.#slackNames.delete(station);
  }

  #dropSaidStation(station: string): void {
    const prefix = K(station, "");
    for (const k of this.#saidCache.keys()) if (k.startsWith(prefix)) this.#saidCache.delete(k);
  }

  forgetStation(station: string, tellSlack: (session: string) => void): void {
    if (this.hasSlackSaid()) {
      const sessions = this.#env.sql.all("SELECT DISTINCT session FROM slack_said WHERE station = ?", [station]);
      if (this.#env.sql.run("DELETE FROM slack_said WHERE station = ?", [station]) > 0) {
        for (const [session] of sessions) tellSlack(String(session));
      }
    }
    if (this.#slackWhoMade) this.#env.sql.run("DELETE FROM slack_who WHERE station = ?", [station]);
    this.#slackNames.delete(station);
    this.#dropSaidStation(station);
  }

  hasSlackSaid(): boolean {
    this.#slackSaidMade ??= this.#env.sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slack_said'").length > 0;
    return this.#slackSaidMade;
  }

  #hasBotColumn(): boolean {
    this.#slackSaidHasBot ??= this.#env.sql.all("PRAGMA table_info(slack_said)").some((c) => String(c[1]) === "bot");
    return this.#slackSaidHasBot;
  }

  /// Whether slack_said's rows written are kept in slack_who as they are (not while slack_said is filled whole: it is
  /// filled whole after).
  get #keepWho(): boolean {
    return this.#slackWhoMade && !this.#fillingSaid;
  }

  /// What transcript items of a session say of Slack, into `slack_said`; calls' results, onto what they sent. Answers
  /// whether anything changed.
  readSlackSaid(station: string, session: string, items: [number, J][]): boolean {
    let changed = false;
    // (the people a row written over named, found again once all is written)
    const again = new Set<string>();
    for (const [n, e] of [...items].sort((a, b) => a[0] - b[0])) {
      const read = readItem(n, e);
      if (read === null) continue;
      if ("said" in read) {
        for (const s of read.said) {
          if (this.#keepWho) {
            const was = this.#env.sql.all(`SELECT user, who, at FROM slack_said WHERE station = ? AND session = ? AND i = ? AND k = ? AND ${HEARD}`, [station, session, n, s.k])[0];
            if (was !== undefined && (s.out || was[0] !== s.user || was[1] !== s.who || was[2] !== s.at)) again.add(slackId(String(was[0])));
          }
          this.#env.sql.run(
            "INSERT OR REPLACE INTO slack_said (station, session, i, k, out, call, user, who, at, dest, text, failed, agent_identity, bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
            [station, session, n, s.k, s.out ? 1 : 0, s.call, s.user, s.who, s.at, s.to, s.text, s.agentIdentity !== null && s.agentIdentity !== undefined ? JSON.stringify(s.agentIdentity) : null, s.bot ? 1 : 0],
          );
          if (this.#keepWho && !s.out && s.user && s.who) this.#heardWho(station, slackId(s.user), s.who, s.at);
          changed = true;
        }
        continue;
      }
      const r = read.result;
      // Its call by its id, else the item just before it.
      const where = r.call !== null ? "call = ?" : "i = ?";
      const row = this.#env.sql.all(`SELECT i, dest, failed, refused FROM slack_said WHERE station = ? AND session = ? AND out = 1 AND ${where} ORDER BY i, k`, [station, session, r.call ?? n - 1])[0];
      if (row === undefined) continue;
      const dest = String(row[1]);
      // A message of its own in a channel: Slack's answer says its thread.
      const to = r.ts !== null && !dest.includes("/") ? `${dest}/${r.ts}` : dest;
      if (to === dest && (row[2] === 1) === r.failed && (row[3] === 1) === r.refused) continue;
      this.#env.sql.run("UPDATE slack_said SET dest = ?, failed = ?, refused = ? WHERE station = ? AND session = ? AND i = ? AND out = 1", [to, r.failed ? 1 : 0, r.refused ? 1 : 0, station, session, row[0] as number]);
      changed = true;
    }
    for (const user of again) this.#whoAgain(station, user);
    if (changed) this.#saidCache.delete(K(station, session));
    return changed;
  }

  /// `user` heard at a station as `who` at `at`, into slack_who: first heard the earliest, named as heard the latest.
  /// What is named and in what order changing lets the names kept go (slackNames).
  #heardWho(station: string, user: string, who: string, at: number): void {
    const was = this.#env.sql.all("SELECT first, who, at FROM slack_who WHERE station = ? AND user = ?", [station, user])[0];
    if (was === undefined) {
      this.#env.sql.run("INSERT INTO slack_who (station, user, first, who, at) VALUES (?, ?, ?, ?, ?)", [station, user, at, who, at]);
      this.#slackNamesStale.add(station);
      return;
    }
    const first = Math.min(was[0] as number, at);
    const later = at >= (was[2] as number);
    const name = later ? who : String(was[1]);
    const last = later ? at : (was[2] as number);
    if (first === was[0] && name === was[1] && last === was[2]) return;
    this.#env.sql.run("UPDATE slack_who SET first = ?, who = ?, at = ? WHERE station = ? AND user = ?", [first, name, last, station, user]);
    if (first !== was[0] || name !== was[1]) this.#slackNamesStale.add(station);
  }

  /// slack_who's row of `user` at a station found again of slack_said (some of their rows gone or written over).
  #whoAgain(station: string, user: string): void {
    const ids = [station, user, `<@${user}>`];
    const of = (r: SqlRow) => slackId(String(r[0])) === user;
    const firsts = this.#env.sql.all(`SELECT user, MIN(at) FROM slack_said WHERE station = ? AND user IN (?, ?) AND ${HEARD} GROUP BY user`, ids).filter(of);
    const lasts = this.#env.sql.all(`SELECT user, who, MAX(at) FROM slack_said WHERE station = ? AND user IN (?, ?) AND ${HEARD} GROUP BY user`, ids).filter(of);
    const was = this.#env.sql.all("SELECT first, who, at FROM slack_who WHERE station = ? AND user = ?", [station, user])[0];
    if (firsts.length === 0) {
      if (was !== undefined) {
        this.#env.sql.run("DELETE FROM slack_who WHERE station = ? AND user = ?", [station, user]);
        this.#slackNamesStale.add(station);
      }
      return;
    }
    const first = Math.min(...firsts.map((r) => r[1] as number));
    const latest = lasts.reduce((a, b) => ((b[2] as number) > (a[2] as number) ? b : a));
    const who = String(latest[1]);
    const at = latest[2] as number;
    if (was !== undefined && first === was[0] && who === was[1] && at === was[2]) return;
    this.#env.sql.run("INSERT OR REPLACE INTO slack_who (station, user, first, who, at) VALUES (?, ?, ?, ?, ?)", [station, user, first, who, at]);
    if (was === undefined || first !== was[0] || who !== was[1]) this.#slackNamesStale.add(station);
  }

  /// slack_said's rows of a station `where` (of a session) go; slack_who's people they may have been the first or the
  /// last heard of found again. Answers whether any went.
  forgetSaid(station: string, where: string, params: SqlValue[]): boolean {
    const going = this.#keepWho ? this.#env.sql.all(`SELECT user, MIN(at), MAX(at) FROM slack_said WHERE station = ? AND ${where} AND ${HEARD} GROUP BY user`, [station, ...params]) : [];
    if (this.#env.sql.run(`DELETE FROM slack_said WHERE station = ? AND ${where}`, [station, ...params]) === 0) return false;
    const again = new Set<string>();
    for (const [raw, lo, hi] of going) {
      const user = slackId(String(raw));
      const was = this.#env.sql.all("SELECT first, at FROM slack_who WHERE station = ? AND user = ?", [station, user])[0];
      if (was === undefined || (lo as number) <= (was[0] as number) || (hi as number) >= (was[1] as number)) again.add(user);
    }
    for (const user of again) this.#whoAgain(station, user);
    if (where.startsWith("session = ?") && typeof params[0] === "string") this.#saidCache.delete(K(station, params[0]));
    else this.#dropSaidStation(station);
    return true;
  }

  /// What a session said in Slack and heard from it within an optional `(own, minAt, maxAt)` filter, in transcript
  /// `(i, k)` order. Uses `slack_said_at (station, session, at, dest)` so older history and `dest = own` rows never
  /// touch table pages, and caches the last window per `(station, session)` across streaming ticks.
  slackSaidRange(station: string, session: string, opts?: SlackSaidRange): readonly Said[] {
    if (!this.hasSlackSaid()) return EMPTY_SAID;
    const own = opts?.own ?? null;
    const minAt = opts?.minAt ?? null;
    const maxAt = opts?.maxAt ?? null;
    const cacheKey = K(station, session);
    const hit = this.#saidCache.get(cacheKey);
    if (hit !== undefined && hit.own === own) {
      this.#saidCache.delete(cacheKey);
      this.#saidCache.set(cacheKey, hit);
      if (hit.minAt === minAt && hit.maxAt === maxAt) return hit.rows;
      const withinMin = hit.minAt === null || (minAt !== null && minAt >= hit.minAt);
      const withinMax = hit.maxAt === null || (maxAt !== null && maxAt <= hit.maxAt);
      if (withinMin && withinMax) {
        if (hit.rows.length === 0) return EMPTY_SAID;
        if (hit.lastSub !== undefined && hit.lastSub.minAt === minAt && hit.lastSub.maxAt === maxAt) return hit.lastSub.rows;
        let allMatch = true;
        for (let idx = 0; idx < hit.rows.length; idx++) {
          const at = hit.rows[idx]!.at;
          if ((minAt !== null && at < minAt) || (maxAt !== null && at >= maxAt)) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return hit.rows;
        const narrowed = hit.rows.filter((s) => (minAt === null || s.at >= minAt) && (maxAt === null || s.at < maxAt));
        const res: readonly Said[] = narrowed.length === 0 ? EMPTY_SAID : narrowed;
        if (hit.rows.length > 256) this.#saidCache.set(cacheKey, { own, minAt, maxAt, rows: res });
        else hit.lastSub = { minAt, maxAt, rows: res };
        return res;
      }
    }
    const hasBot = this.#hasBotColumn();
    const select = hasBot
      ? "SELECT i, k, out, call, user, who, at, dest, text, failed, refused, agent_identity, bot FROM slack_said WHERE station = ? AND session = ?"
      : "SELECT i, k, out, call, user, who, at, dest, text, failed, refused, agent_identity FROM slack_said WHERE station = ? AND session = ?";
    let query = select;
    const params: SqlValue[] = [station, session];
    let filtered = false;
    if (minAt !== null) {
      query += " AND at >= ?";
      params.push(minAt);
      filtered = true;
    }
    if (maxAt !== null) {
      query += " AND at < ?";
      params.push(maxAt);
      filtered = true;
    }
    if (own !== null) {
      query += " AND dest != ?";
      params.push(own);
      filtered = true;
    }
    // Include disjoint index-range seeks for legacy out-of-range timestamps (`at < 0` / `at >= MAX_SAID_AT`) excluded
    // by the window predicate so read-only healing can recover and re-filter them against `[minAt, maxAt)`.
    if (minAt !== null && minAt > 0) {
      query += ` UNION ALL ${select} AND at < 0`;
      params.push(station, session);
      if (own !== null) {
        query += " AND dest != ?";
        params.push(own);
      }
    }
    if (maxAt !== null && maxAt < MAX_SAID_AT) {
      query += ` UNION ALL ${select} AND at >= ?`;
      params.push(station, session, MAX_SAID_AT);
      if (own !== null) {
        query += " AND dest != ?";
        params.push(own);
      }
    }
    if (!filtered) query += " ORDER BY i, k";
    let repairedAt: Map<number, number> | null = null;
    const recoverAt = (i: number): number => {
      repairedAt ??= new Map();
      const cached = repairedAt.get(i);
      if (cached !== undefined) return cached;
      const row = this.#env.sql.all("SELECT json FROM transcript WHERE station = ? AND session = ? AND i = ? LIMIT 1", [station, session, i])[0];
      const entry = row !== undefined ? parse(row[0]) : null;
      const recovered = typeof entry?.at === "string" ? (epochMs(entry.at) ?? 0) : 0;
      repairedAt.set(i, recovered);
      return recovered;
    };
    const rows: Said[] = [];
    for (const r of this.#env.sql.all(query, params)) {
      const i = r[0] as number;
      const rawAt = Number(r[6]);
      const valid = Number.isFinite(rawAt) && rawAt >= 0 && rawAt < MAX_SAID_AT;
      const at = valid ? rawAt : recoverAt(i);
      if (!valid && ((minAt !== null && at < minAt) || (maxAt !== null && at >= maxAt))) continue;
      const rawIdentity = typeof r[11] === "string" ? parse(r[11]) : null;
      const agentIdentity = rawIdentity !== null && typeof rawIdentity === "object" && !Array.isArray(rawIdentity) ? rawIdentity : null;
      rows.push({
        i, k: r[1] as number, out: r[2] === 1, call: (r[3] as string | null) ?? null, user: (r[4] as string | null) ?? null,
        who: (r[5] as string | null) ?? null, at, to: r[7] as string, text: r[8] as string, failed: r[9] === 1,
        refused: r[10] === 1, agentIdentity, bot: hasBot && r[12] === 1,
      });
    }
    if (filtered && rows.length > 1) rows.sort((a, b) => (a.i - b.i) || (a.k - b.k));
    const result: readonly Said[] = rows.length === 0 ? EMPTY_SAID : rows;
    if (this.#saidCache.size >= SAID_CACHE_MOST && !this.#saidCache.has(cacheKey)) {
      const oldest = this.#saidCache.keys().next().value;
      if (oldest !== undefined) this.#saidCache.delete(oldest);
    }
    this.#saidCache.set(cacheKey, { own, minAt, maxAt, rows: result });
    return result;
  }

  /// What a session said in Slack and heard from it, in the order of its transcript.
  slackSaid(station: string, session: string): Said[] {
    return [...this.slackSaidRange(station, session)];
  }

  /// The Slack people a station's agents were given messages from, by Slack id: their names as last heard (a bot is said
  /// as its mention, `<@U…>`: its id out of it), in the order they were first heard. Read of slack_who, kept until
  /// what it names or its order changes (`#slackNamesStale`), and the list it was while it reads the same.
  slackNames(station: string): [string, string][] {
    if (!this.hasSlackSaid()) return [];
    const was = this.#slackNames.get(station);
    if (was !== undefined && !this.#slackNamesStale.has(station)) return was;
    this.#slackNamesStale.delete(station);
    const names: [string, string][] = this.#slackWhoMade
      ? this.#env.sql.all("SELECT user, who FROM slack_who WHERE station = ? ORDER BY first, user", [station]).map((r) => [String(r[0]), String(r[1])])
      : [...new Map(this.#env.sql.all(`SELECT user, who FROM slack_said WHERE station = ? AND ${HEARD} ORDER BY at`, [station]).map((r) => [slackId(String(r[0])), String(r[1])])).entries()];
    const kept = was !== undefined && equal(was, names) ? was : names;
    this.#slackNames.set(station, kept);
    return kept;
  }
}
