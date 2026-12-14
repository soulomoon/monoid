// Documents, station overview parts, workspace preferences, drafts, and unconfirmed local tables (account.ts).
import type { SqlValue } from "../host.ts";
import type { Topic } from "../protocol.ts";
import { hex, isObject, sha256, utf8 } from "../util.ts";
import { work } from "../work.ts";
import { type DbEnv, type Doc, type J, K, frozen, parse } from "./collection.ts";
import { type SchemaSnapshot, ensureOverviewParts, ensureSyncTag, HOT_PART_COLUMNS, OVERVIEW_PROFILED, overviewProfilesOf, PART_COLUMNS, partRev, PROFILE_PART_COLUMNS, PROFILE_PART_SET } from "./schema.ts";

export type SyncTagRecord = { etag: string; scope: string };

export type TagConfirmResult = "matched" | "mismatch" | "error";

export type UsageDocMeta = {
  from: number | null;
  detailsPreparing: boolean;
  historyPending: boolean;
  hasHistory: boolean;
  historyUnavailable: boolean;
  hasRemoteRuns: boolean;
  confirmed: number | null;
  /// The station was still reading what was spent as it answered (its counter catching up on transcripts): a call it
  /// records later may be stamped long before, so what is held is read whole, never by its last days.
  reading: boolean;
  /// When it was last read whole, and in what zone (its `usage_meta` row, which `sync.ts` writes beside a whole read).
  wholeAt: number | null;
  tz: number | null;
};

/// Whether a station's `usage_meta` (when it was last read whole, its `from` then) still speaks of what is held, its
/// `from` now: the 60 days rolled on a whole number of days since, a week at most. One of another zone (a part of a day
/// off), or left by a core from before over a whole read of its own since, does not.
export function usageWholeHolds(heldFrom: number | null, metaFrom: number | null): boolean {
  if (heldFrom === null || metaFrom === null) return false;
  const d = heldFrom - metaFrom;
  return d >= 0 && d <= 7 * 86_400_000 && d % 86_400_000 === 0;
}

export class DocsStore {
  readonly #env: DbEnv;
  /// Each preloaded window holds every match, so an absent address stays a miss even after chat reads fill the LRU.
  readonly #loadedByKind = new Map<string, Map<string, J>>();
  /// Monotonic per-station write counter bumped on every `station(kind='usage')` put/drop (for in-flight SSE baseline checks).
  readonly #usageRev = new Map<string, number>();
  /// Whether each overview's part the chat list reads is kept (`station_part`; it could not be made without room).
  #parts = false;
  /// Whether cold profile columns live in `station_part_profiles` (vs legacy `station_part` on an older read-only DB).
  #profileParts = false;
  /// Whether `workspace_pref` exists (always true on migrated writable DBs; checked on read-only DBs).
  #workspacePref = true;
  /// Whether `sync_tag` exists for persisted conditional validators (`overview` / `marks` / `shared`).
  #syncTag = false;
  /// Which table holds each overview part column this database keeps (`station_part` or `station_part_profiles`).
  readonly #tableOf = new Map<string, "station_part" | "station_part_profiles">();
  /// The profiles read of each station's overview, one by one (overviewProfile): let go of as its profiles change.
  readonly #profilesRead = new Map<string, Set<string>>();

  constructor(env: DbEnv) {
    this.#env = env;
  }

  openParts(readOnly: boolean, snapshot?: SchemaSnapshot): void {
    const sql = this.#env.sql;
    if (!readOnly) {
      try {
        ensureOverviewParts(sql, snapshot);
        ensureSyncTag(sql, snapshot);
        this.#syncTag = true;
        this.#parts = true;
        this.#profileParts = true;
        for (const [column] of HOT_PART_COLUMNS) this.#tableOf.set(column, "station_part");
        for (const [column] of PROFILE_PART_COLUMNS) this.#tableOf.set(column, "station_part_profiles");
      } catch {
        // No room to make it: each part is read of its overview, by SQLite, this time.
      }
      return;
    }
    this.#parts = snapshot ? snapshot.tables.has("station_part") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'station_part'").length > 0;
    for (const r of this.#parts ? sql.all("PRAGMA table_info(station_part)") : []) this.#tableOf.set(String(r[1]), "station_part");
    this.#profileParts = snapshot ? snapshot.tables.has("station_part_profiles") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'station_part_profiles'").length > 0;
    for (const r of this.#profileParts ? sql.all("PRAGMA table_info(station_part_profiles)") : []) this.#tableOf.set(String(r[1]), "station_part_profiles");
    this.#workspacePref = snapshot ? snapshot.tables.has("workspace_pref") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_pref'").length > 0;
    this.#syncTag = snapshot ? snapshot.tables.has("sync_tag") : sql.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_tag'").length > 0;
  }

  syncTag(station: string, kind: string): SyncTagRecord | null {
    if (!this.#syncTag) return null;
    const r = this.#env.sql.all("SELECT etag, scope FROM sync_tag WHERE station = ? AND kind = ?", [station, kind])[0];
    return typeof r?.[0] === "string" && typeof r?.[1] === "string" ? { etag: r[0], scope: r[1] } : null;
  }

  clearSyncTag(station: string, kind: string): void {
    if (!this.#syncTag) return;
    this.#env.write(() => {
      this.#env.run("DELETE FROM sync_tag WHERE station = ? AND kind = ?", [station, kind]);
    });
  }

  #writeStationTagInTx(station: string, kind: "overview" | "usage", tag: SyncTagRecord | null | undefined): void {
    if (!this.#syncTag) return;
    if (tag === undefined || tag === null) this.#env.run("DELETE FROM sync_tag WHERE station = ? AND kind = ?", [station, kind]);
    else this.#env.run("INSERT OR REPLACE INTO sync_tag (station, kind, etag, scope) VALUES (?, ?, ?, ?)", [station, kind, tag.etag, tag.scope]);
  }

  /// The account's own documents (`me`, `login_sessions`, `admin/<list>`).
  accountDoc(name: string): J {
    return this.#doc(K("acct", name), "SELECT json FROM account_doc WHERE name = ?", [name]);
  }

  putAccountDoc(name: string, value: J, confirmed: number | null, topic: Topic | null): boolean {
    return this.#putDoc(K("acct", name), value, { table: "account_doc", keys: ["name"], of: [name], confirmed }, topic);
  }

  dropAccountDoc(name: string, topic: Topic | null): void {
    this.#dropDoc(K("acct", name), "DELETE FROM account_doc WHERE name = ?", [name], topic);
  }

  workspace(id: string): J {
    return this.#doc(K("ws", id), "SELECT json FROM workspace WHERE id = ?", [id]);
  }

  /// Cross-workspace `station_memberships` stored beside `workspace` (in `workspace_pref`) so views that read
  /// `workspace` for members/stations/role never pay to read repeated peer owner lists from SQLite.
  workspaceMemberships(id: string): J {
    if (!this.#workspacePref) return undefined;
    return this.workspacePref(id, "station_memberships");
  }

  putWorkspace(id: string, value: J, confirmed: number | null): void {
    const topic: Topic = { topic: "workspace", workspace: id };
    if (this.#workspacePref && isObject(value) && "station_memberships" in value) {
      const { station_memberships, ...rest } = value;
      this.#env.write(() => {
        this.#putDoc(K("ws", id), rest, { table: "workspace", keys: ["id"], of: [id], confirmed }, topic);
        this.putWorkspacePref(id, "station_memberships", station_memberships === undefined ? undefined : station_memberships, topic);
      });
      return;
    }
    this.#env.write(() => {
      if (this.#workspacePref) this.putWorkspacePref(id, "station_memberships", undefined, topic);
      this.#putDoc(K("ws", id), value, { table: "workspace", keys: ["id"], of: [id], confirmed }, topic);
    });
  }

  dropWorkspace(id: string): void {
    const topic: Topic = { topic: "workspace", workspace: id };
    this.#env.write(() => {
      if (this.#workspacePref) this.putWorkspacePref(id, "station_memberships", undefined, null);
      for (const key of this.#loadedByKind.keys()) {
        if (key.startsWith(`${id}\0`) || key.startsWith("\0")) this.#loadedByKind.delete(key);
      }
      this.#dropDoc(K("ws", id), "DELETE FROM workspace WHERE id = ?", [id], topic);
    });
  }

  workspaceIds(): string[] {
    return this.#env.sql.all("SELECT id FROM workspace").map((r) => String(r[0]));
  }

  clearPreloaded(): void {
    this.#loadedByKind.clear();
  }

  forgetStation(station: string): void {
    for (const rows of this.#loadedByKind.values()) rows.delete(station);
  }

  #stationWindow(station: string, kind: string): Map<string, J> | undefined {
    const slash = station.indexOf("/");
    return slash > 0 ? this.#loadedByKind.get(`${station.slice(0, slash)}\0${kind}`) : undefined;
  }

  stationDoc(station: string, kind: string): J {
    if (this.#loadedByKind.size > 0) {
      const rows = this.#stationWindow(station, kind) ?? this.#loadedByKind.get(`\0${kind}`);
      if (rows) return rows.get(station);
    }
    const key = K("st", station, kind);
    const read = kind === "overview" && !this.#env.cache.has(key);
    const v = this.#doc(key, "SELECT json FROM station WHERE address = ? AND kind = ?", [station, kind]);
    if (read && v !== undefined) work.overviewsRead++;
    return v;
  }

  /// Under BINARY collation the prefix "workspace/" ends just before "workspace0".
  preloadWorkspaceStationDocs(workspace: string, kind: string, addresses: readonly string[]): void {
    const usageDays = kind === "usage_index" || kind === "usage_summary";
    if (!usageDays && (kind < "memory" || kind >= "memorz")) {
      // Other kinds have only the primary key. Read just the missing addresses and keep them in the LRU.
      const missing = addresses.filter((address) => !this.#env.cache.has(K("st", address, kind)));
      if (missing.length === 0) return;
      const rows = this.#env.sql.all(
        "SELECT s.address, s.json FROM json_each(?) AS k CROSS JOIN station AS s WHERE s.address = k.value AND s.kind = ?",
        [JSON.stringify(missing), kind],
      );
      for (const [address, json] of rows) this.#env.cache.set(K("st", String(address), kind), frozen(readable(json)) ?? null);
      for (const address of missing) {
        const key = K("st", address, kind);
        if (!this.#env.cache.has(key)) this.#env.cache.set(key, null);
      }
      return;
    }
    const window = `${workspace}\0${kind}`;
    if (this.#loadedByKind.has(window)) return;
    const prefix = `${workspace}/`;
    const rows = usageDays
      ? workspace
        ? this.#env.sql.all("SELECT address, json FROM station WHERE kind = ? AND kind IN ('usage_index', 'usage_summary') AND address >= ? AND address < ?", [kind, prefix, `${workspace}0`])
        : this.#env.sql.all("SELECT address, json FROM station WHERE kind = ? AND kind IN ('usage_index', 'usage_summary')", [kind])
      : workspace
        ? this.#env.sql.all("SELECT address, json FROM station WHERE kind = ? AND kind >= 'memory' AND kind < 'memorz' AND address >= ? AND address < ?", [kind, prefix, `${workspace}0`])
        : this.#env.sql.all("SELECT address, json FROM station WHERE kind = ? AND kind >= 'memory' AND kind < 'memorz'", [kind]);
    const byAddr = new Map<string, J>();
    for (const [address, json] of rows) {
      const station = String(address);
      const value = frozen(readable(json));
      if (value != null) byAddr.set(station, value);
      this.#env.cache.set(K("st", station, kind), value ?? null);
    }
    for (const station of addresses) {
      if ((!workspace || station.startsWith(prefix)) && !byAddr.has(station)) this.#env.cache.set(K("st", station, kind), null);
    }
    this.#loadedByKind.set(window, byAddr);
    if (this.#loadedByKind.size > 64) this.#loadedByKind.delete(this.#loadedByKind.keys().next().value!);
  }

  /// Of each station's documents of kind `prefix` + `<from>\n<to>\n<step>` (a workload window kept: station/link.ts
  /// `workloadKey`), the one of `stepMs` overlapping `[from, to)` that ends last, as its kind and value: what a window
  /// just moved on (a step boundary crossed) shows while it is read. Two statements whatever the stations: their kinds,
  /// then the documents chosen.
  nearestWindowDocs(addresses: readonly string[], prefix: string, from: number, to: number, stepMs: number): Map<string, J> {
    const out = new Map<string, J>();
    if (addresses.length === 0) return out;
    const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const kinds = this.#env.sql.all(
      "SELECT s.address, s.kind FROM json_each(?) AS k CROSS JOIN station AS s WHERE s.address = k.value AND s.kind >= ? AND s.kind < ?",
      [JSON.stringify(addresses), prefix, upper],
    );
    const best = new Map<string, { kind: string; to: number }>();
    for (const [address, kind] of kinds) {
      const parts = String(kind).slice(prefix.length).split("\n");
      if (parts.length !== 3) continue;
      const wFrom = Number(parts[0]), wTo = Number(parts[1]), wStep = Number(parts[2]);
      if (!Number.isFinite(wFrom) || !Number.isFinite(wTo) || wStep !== stepMs || wTo <= from || wFrom >= to || (wFrom - from) % stepMs !== 0) continue;
      if (wFrom === from && wTo === to) continue;
      const at = String(address);
      const had = best.get(at);
      if (had === undefined || wTo > had.to) best.set(at, { kind: String(kind), to: wTo });
    }
    if (best.size === 0) return out;
    const pairs = [...best].map(([address, b]) => [address, b.kind]);
    const rows = this.#env.sql.all(
      "SELECT s.address, s.json FROM json_each(?) AS k CROSS JOIN station AS s WHERE s.address = json_extract(k.value, '$[0]') AND s.kind = json_extract(k.value, '$[1]')",
      [JSON.stringify(pairs)],
    );
    for (const [address, json] of rows) {
      const value = frozen(readable(json));
      if (value !== null && value !== undefined) out.set(String(address), value);
    }
    return out;
  }

  stationConfirmed(station: string, kind: string): number | null {
    const r = this.#env.sql.all("SELECT confirmed FROM station WHERE address = ? AND kind = ?", [station, kind])[0];
    return typeof r?.[0] === "number" ? r[0] : null;
  }

  /// Lightweight scalar metadata read of a station's usage doc without loading/parsing the 60-day JSON blob.
  stationUsageMeta(station: string): UsageDocMeta | null {
    const cached = this.#env.cache.get(K("st", station, "usage"));
    if (cached !== undefined && cached !== null && typeof cached === "object") {
      return {
        from: typeof cached.from === "number" ? cached.from : null,
        detailsPreparing: cached.detailsPreparing === true,
        historyPending: cached.historyPending === true,
        hasHistory: cached.history !== null && typeof cached.history === "object" && !Array.isArray(cached.history),
        historyUnavailable: cached.historyUnavailable === true,
        hasRemoteRuns: Array.isArray(cached.remoteRuns),
        reading: cached.reading === true,
        ...this.usageConfirmedWhole(station, typeof cached.from === "number" ? cached.from : null),
      };
    }
    const r = this.#env.sql.all(
      "SELECT json_extract(s.json, '$.from'), json_extract(s.json, '$.detailsPreparing'), json_extract(s.json, '$.historyPending'), json_type(s.json, '$.history'), json_extract(s.json, '$.historyUnavailable'), json_type(s.json, '$.remoteRuns'), s.confirmed, json_extract(s.json, '$.reading'), json_extract(m.json, '$.wholeAt'), json_extract(m.json, '$.tz'), json_extract(m.json, '$.from') FROM station s LEFT JOIN station m ON m.address = s.address AND m.kind = 'usage_meta' WHERE s.address = ? AND s.kind = 'usage'",
      [station],
    )[0];
    if (r === undefined) return null;
    return {
      from: typeof r[0] === "number" ? r[0] : null,
      detailsPreparing: r[1] === 1 || r[1] === "true",
      historyPending: r[2] === 1 || r[2] === "true",
      hasHistory: r[3] === "object",
      historyUnavailable: r[4] === 1 || r[4] === "true",
      hasRemoteRuns: r[5] === "array",
      confirmed: typeof r[6] === "number" ? r[6] : null,
      reading: r[7] === 1 || r[7] === "true",
      // (said of these days' read whole alone: one of another zone's, or another core's whole read since, says none)
      ...(usageWholeHolds(typeof r[0] === "number" ? r[0] : null, typeof r[10] === "number" ? r[10] : null)
        ? { wholeAt: typeof r[8] === "number" ? r[8] : null, tz: typeof r[9] === "number" ? r[9] : null }
        : { wholeAt: null, tz: null }),
    };
  }

  /// When a station's usage was confirmed, and when what is held (`heldFrom` its `from`) was last read whole and in what
  /// zone: its `usage_meta` row, where it still speaks of what is held (`usageWholeHolds`). One statement, at the
  /// moment a read is decided; the 60 days' text is never parsed, and nothing made of them (their rollups) says it.
  usageConfirmedWhole(station: string, heldFrom: number | null): { confirmed: number | null; wholeAt: number | null; tz: number | null } {
    const r = this.#env.sql.all(
      "SELECT s.confirmed, m.json FROM station s LEFT JOIN station m ON m.address = s.address AND m.kind = 'usage_meta' WHERE s.address = ? AND s.kind = 'usage'",
      [station],
    )[0];
    const confirmed = typeof r?.[0] === "number" ? r[0] : null;
    let m: J;
    try {
      m = typeof r?.[1] === "string" ? JSON.parse(r[1]) : undefined;
    } catch {
      m = undefined;
    }
    return isObject(m) && typeof m.wholeAt === "number" && typeof m.tz === "number" && typeof m.from === "number" && usageWholeHolds(heldFrom, m.from)
      ? { confirmed, wholeAt: m.wholeAt, tz: m.tz }
      : { confirmed, wholeAt: null, tz: null };
  }

  usageDocRev(station: string): number {
    return this.#usageRev.get(station) ?? 0;
  }

  /// Update only `confirmed` (and optional `sync_tag`) for an unchanged station doc (e.g. 304 Not Modified),
  /// avoiding rewriting `json` or invalidating `usage_rollup`.
  touchStationConfirmed(station: string, kind: "overview" | "usage", confirmed: number, tag?: SyncTagRecord | null): void {
    this.#env.write(() => {
      this.#env.run("UPDATE station SET confirmed = ? WHERE address = ? AND kind = ?", [confirmed, station, kind]);
      if (tag !== undefined) this.#writeStationTagInTx(station, kind, tag);
    });
  }

  /// Atomically update `confirmed` on a `304 Not Modified` ONLY if `sync_tag` still matches `(sentEtag, sentScope)`
  /// in the same SQLite write transaction (zero access to `station.json`).
  /// Returns `"matched"` (including read-only DBs where tag still matches), `"mismatch"` (local doc replaced), or `"error"` (SQL failure).
  touchStationConfirmedIfTagMatches(
    station: string,
    kind: "overview" | "usage",
    confirmed: number,
    sentEtag: string,
    sentScope: string,
    readOnly: boolean,
  ): TagConfirmResult {
    if (!this.#syncTag) return "mismatch";
    let rows: SqlValue[][];
    try {
      rows = this.#env.sql.all("SELECT etag, scope FROM sync_tag WHERE station = ? AND kind = ?", [station, kind]);
    } catch {
      return "error";
    }
    if (rows.length === 0 || String(rows[0]![0]) !== sentEtag || String(rows[0]![1]) !== sentScope) {
      return "mismatch";
    }
    if (readOnly) {
      return "matched";
    }
    let result: TagConfirmResult = "error";
    try {
      this.#env.write(() => {
        const cur = this.#env.sql.all("SELECT etag, scope FROM sync_tag WHERE station = ? AND kind = ?", [station, kind]);
        if (cur.length === 0 || String(cur[0]![0]) !== sentEtag || String(cur[0]![1]) !== sentScope) {
          result = "mismatch";
          return;
        }
        this.#env.run("UPDATE station SET confirmed = ? WHERE address = ? AND kind = ?", [confirmed, station, kind]);
        result = "matched";
      });
    } catch {
      return "error";
    }
    return result;
  }

  putStationDoc(station: string, kind: string, value: J, confirmed: number | null, topic: Topic | null, cache = true, tag?: SyncTagRecord | null, reuseFrozen = false): void {
    if (value === undefined) return this.dropStationDoc(station, kind, topic);
    if (kind === "usage") this.#usageRev.set(station, (this.#usageRev.get(station) ?? 0) + 1);
    const doc = { table: "station", keys: ["address", "kind"], of: [station, kind], confirmed };
    const around = kind === "overview"
      ? (put: () => void) => this.#overviewWritten(station, put)
      : kind === "usage"
        ? (put: () => void) => this.#usageWritten(station, put)
        : undefined;
    // Station memory skips the shared LRU on write. Update any loaded windows in the same transaction.
    const scoped = this.#stationWindow(station, kind);
    const all = this.#loadedByKind.get(`\0${kind}`);
    const keep = scoped || all ? (held: J) => {
      scoped?.set(station, held);
      all?.set(station, held);
    } : undefined;
    const write = () => this.#putDoc(K("st", station, kind), value, doc, topic, around, cache, reuseFrozen, keep);
    if (kind === "overview" || kind === "usage") {
      this.#env.write(() => {
        if (kind === "usage") this.dropStationDoc(station, "usage_index", null);
        write();
        this.#writeStationTagInTx(station, kind, tag);
      });
      return;
    }
    write();
  }

  #forgetDays(station: string): void {
    for (const kind of ["usage_summary", "usage_index", "usage_head0", "usage_head1"]) this.#env.cache.delete(K("st", station, kind));
  }

  dropStationDoc(station: string, kind: string, topic: Topic | null): void {
    if (kind === "usage") this.#usageRev.set(station, (this.#usageRev.get(station) ?? 0) + 1);

    const drop = () => {
      if (kind === "usage_index") {
        this.#forgetDays(station);
        for (const k of ["usage_summary", "usage_head0", "usage_head1"]) this.dropStationDoc(station, k, null);
      }
      if (this.#env.run("DELETE FROM station WHERE address = ? AND kind = ?", [station, kind]) > 0 && topic) this.#env.tell(topic);
      this.#env.cache.set(K("st", station, kind), null);
      this.#stationWindow(station, kind)?.delete(station);
      this.#loadedByKind.get(`\0${kind}`)?.delete(station);
      if (kind === "overview" || kind === "usage") this.#writeStationTagInTx(station, kind, null);
      // (what was said of its whole read goes with it)
      if (kind === "usage") this.#env.run("DELETE FROM station WHERE address = ? AND kind = 'usage_meta'", [station]);
    };
    if (kind === "overview") {
      this.#env.write(() => this.#overviewWritten(station, drop));
    } else if (kind === "usage") {
      this.#env.write(() => this.#usageWritten(station, drop));
    } else {
      this.#env.write(drop);
    }
  }

  /// A cold list and its overview part in one point read. No list gives no row. A missing part
  /// leaves overviewPart free to derive it from the station JSON as usual.
  chatListWithPart(station: string): boolean | undefined {
    const key = K("part", station);
    if (this.#tableOf.get("part") !== "station_part" || this.#env.cache.has(key)) return undefined;
    const row = this.#env.sql.all("SELECT p.part FROM list AS l LEFT JOIN station_part AS p ON p.address = l.station WHERE l.station = ?1 AND l.list = 'chats'", [station])[0];
    if (typeof row?.[0] === "string") this.#keepOverviewColumn(key, row[0]);
    return row !== undefined;
  }

  /// What the chat list reads of a station's overview (schema.ts overviewPartOf), undefined while none is held: kept
  /// beside it (`station_part`, by triggers), not the overview, which is not read.
  overviewPart(station: string): J {
    return this.#overviewColumn(station, "part");
  }

  /// What a station's row reads of its overview (schema.ts overviewRowOf), undefined while none is held or it is not an
  /// object: kept beside its part (`station_part.row`), not in it, so the chat list reads and parses what it did.
  overviewRow(station: string): J {
    return this.#overviewColumn(station, "row");
  }

  /// What a chat's page reads of its station's overview (schema.ts overviewChatOf), undefined while none is held or it
  /// is not an object: kept beside its part (`station_part.chat`), not the overview, which is not read.
  overviewChat(station: string): J {
    return this.#overviewColumn(station, "chat");
  }

  /// The stations a station took the place of (schema.ts overviewFormerlyOf), undefined while no overview is held:
  /// kept beside its part (`station_part.formerly`).
  overviewFormerly(station: string): J {
    return this.#overviewColumn(station, "formerly");
  }

  /// A station's own software as its overview lists it (schema.ts overviewSoftwareOf), undefined while no overview is
  /// held or it lists none: kept beside its part (`station_part.software`).
  overviewSoftware(station: string): J {
    return this.#overviewColumn(station, "software");
  }

  /// What the workspace's profiles read of a station's overview (schema.ts overviewProfiledOf), undefined while no
  /// overview is held: kept beside its part (`station_part_profiles.profiled`). When the full overview is already
  /// cached in memory, project `OVERVIEW_PROFILED` from it instead of issuing a second SQLite read.
  overviewProfiled(station: string): J {
    const key = K("profiled", station);
    if (this.#env.cache.has(key)) return this.#env.cache.get(key) ?? undefined;
    const full = this.#env.cache.get(K("st", station, "overview"));
    if (full !== undefined) {
      let v: J;
      if (isObject(full)) {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(full)) if ((OVERVIEW_PROFILED as readonly string[]).includes(k)) out[k] = full[k];
        v = frozen(out);
      }
      this.#env.cache.set(key, v ?? null);
      return v;
    }
    return this.#overviewColumn(station, "profiled");
  }

  /// What the connects' list and a connect's page read of a station's overview (schema.ts overviewConnectsOf),
  /// undefined while no overview is held: kept beside its part (`station_part.connects`).
  overviewConnects(station: string): J {
    return this.#overviewColumn(station, "connects");
  }

  /// What the settings' automatic decisions and archiving read of a station's overview (schema.ts overviewSettingsOf),
  /// undefined while no overview is held or it is not an object: kept beside its part (`station_part.settings`).
  overviewSettings(station: string): J {
    return this.#overviewColumn(station, "settings");
  }

  /// A station's active cloud origin (`mesh.origin` when not `removed`, schema.ts overviewOriginOf): kept beside its
  /// part (`station_part.origin`).
  overviewOrigin(station: string): J {
    return this.#overviewColumn(station, "origin");
  }

  /// Lightweight summary of station-level connect/profile alerts (`station_part.alerts`, schema.ts overviewAlertsOf).
  overviewAlerts(station: string): J {
    return this.#overviewColumn(station, "alerts");
  }

  /// The profile `id` of a station's overview, whole, undefined where it has none such (schema.ts overviewProfilesOf):
  /// that one alone read out of the column of its profiles by SQLite, not the overview, nor its other profiles.
  overviewProfile(station: string, id: string): J {
    const key = K("profile", station, id);
    if (this.#env.cache.has(key)) return this.#env.cache.get(key) ?? undefined;
    let read = this.#profilesRead.get(station);
    if (read === undefined) this.#profilesRead.set(station, (read = new Set()));
    read.add(id);
    const path = `$.${JSON.stringify(id)}`;
    const table = this.#tableOf.get("profiles");
    const kept = table !== undefined ? this.#env.sql.all(`SELECT profiles IS NOT NULL, profiles -> ? FROM ${table} WHERE address = ?`, [path, station])[0] : undefined;
    const r = kept !== undefined && kept[0] === 1
      ? kept[1]
      : this.#env.sql.all(`SELECT (${overviewProfilesOf("st.json")}) -> ? FROM station AS st WHERE st.address = ? AND st.kind = 'overview' AND json_valid(st.json)`, [path, station])[0]?.[0];
    const text = typeof r === "string" ? r : undefined;
    if (text !== undefined) {
      work.overviewParts++;
      work.overviewPartChars += text.length;
    }
    const v = text === undefined ? undefined : frozen(JSON.parse(text));
    this.#env.cache.set(key, v ?? null);
    return v;
  }

  /// Column `column` of a station's part (schema.ts PART_COLUMNS), parsed, kept till it changes.
  #overviewColumn(station: string, column: string): J {
    const key = K(column, station);
    if (this.#env.cache.has(key)) return this.#env.cache.get(key) ?? undefined;
    return this.#keepOverviewColumn(key, this.#columnText(station, column));
  }

  #keepOverviewColumn(key: string, text: string | undefined): J {
    if (text !== undefined) {
      work.overviewParts++;
      work.overviewPartChars += text.length;
    }
    const v = text === undefined ? undefined : frozen(JSON.parse(text));
    this.#env.cache.set(key, v ?? null);
    return v;
  }

  /// Column `column` of a station's part as the database holds it; where it holds none (it could not keep the parts,
  /// a database a newer core wrote, or a core from before the column keeps the parts now by its own triggers: a web
  /// page still open from before), made of the overview by SQLite as it is read.
  #columnText(station: string, column: string): string | undefined {
    const table = this.#tableOf.get(column);
    const kept = table !== undefined ? this.#env.sql.all(`SELECT ${column} FROM ${table} WHERE address = ?`, [station])[0] : undefined;
    if (typeof kept?.[0] === "string") return kept[0];
    const of = PART_COLUMNS.find(([c]) => c === column)![1];
    const r = this.#env.sql.all(`SELECT ${of("st.json")} FROM station AS st WHERE st.address = ? AND st.kind = 'overview' AND json_valid(st.json)`, [station])[0];
    return typeof r?.[0] === "string" ? r[0] : undefined;
  }

  /// Whether a station's overview is held: by its key alone, its JSON not read.
  overviewHeld(station: string): boolean {
    const held = this.#env.cache.get(K("st", station, "overview"));
    if (held !== undefined) return held !== null;
    return this.#env.sql.all("SELECT 1 FROM station WHERE address = ? AND kind = 'overview'", [station]).length > 0;
  }

  /// Station capabilities and maker names used by a model catalog page.
  overviewModelFields(station: string): J {
    const cached = this.#env.cache.get(K("st", station, "overview"));
    if (cached !== undefined) {
      if (!isObject(cached)) return cached;
      const { profileModelPolicy, profileModelDelta, profileDisabledModels, modelMakers } = cached;
      return { profileModelPolicy, profileModelDelta, profileDisabledModels, modelMakers };
    }
    const row = this.#env.sql.all(
      `SELECT json_type(json), json_type(json, '$.profileModelDelta'), json_type(json, '$.profileDisabledModels'),
              json -> '$.modelMakers', json_type(json, '$.profileModelPolicy') FROM station WHERE address = ? AND kind = 'overview'`,
      [station],
    )[0];
    if (row === undefined) return undefined;
    if (row[0] !== "object") return null;
    return {
      profileModelDelta: row[1] === "true",
      profileDisabledModels: row[2] === "true",
      modelMakers: parse(row[3]),
      profileModelPolicy: row[4] === "true",
    };
  }

  /// What each column of a station's part is now, as its revision says it (schema.ts partRev): -1 where it holds no text
  /// (none held, or the overview not an object), its revision where it holds one, null where nothing says (a row a core
  /// that knows nothing of them put in, or a database that keeps no parts). A few numbers: no text read.
  #partRevs(station: string): (number | null)[] {
    if (!this.#parts) return PART_COLUMNS.map(() => null);
    const r = this.#profileParts
      ? this.#env.sql.all(
          `SELECT ${PART_COLUMNS.map(([c]) => {
            const a = PROFILE_PART_SET.has(c) ? "pp" : "p";
            return `CASE WHEN ${a}.${partRev(c)} IS NOT NULL AND ${a}.${c} IS NULL THEN -1 ELSE ${a}.${partRev(c)} END`;
          }).join(", ")} FROM station_part p LEFT JOIN station_part_profiles pp ON pp.address = p.address WHERE p.address = ?`,
          [station],
        )[0]
      : this.#env.sql.all(`SELECT ${PART_COLUMNS.map(([c]) => `CASE WHEN ${partRev(c)} IS NOT NULL AND ${c} IS NULL THEN -1 ELSE ${partRev(c)} END`).join(", ")} FROM station_part WHERE address = ?`, [station])[0];
    return PART_COLUMNS.map((_, i) => (r === undefined ? -1 : typeof r[i] === "number" ? r[i] : null));
  }

  /// The overview written or dropped by `write`, its part with it (the triggers): said only where a column of the part
  /// changed (its revision moved, or nothing says it did not), as `$overview-<column>` (what the chat list reads,
  /// `$overview-part`; a station's row, `$overview-row`; a chat's page, `$overview-chat`; a link to a chat,
  /// `$overview-formerly`), what the cache holds of it let go and read again as a reader asks (#overviewColumn); and
  /// where the overview is not what it was, as `$overview-fit`. What is kept beside the overview and its part
  /// (db/kept.ts: its verdict, its accounts' rows) is made again of them as they are written, a column read for it only
  /// where a value kept is to be made again.
  #overviewWritten(station: string, write: () => void): void {
    this.#env.write(() => {
      const before = this.#partRevs(station);
      const key = K("st", station, "overview");
      const was = this.#env.cache.get(key);
      const overview = this.#env.kept.writing("station", [station], "overview");
      const profiled = this.#env.kept.writing("station_part_profiles", [station]);
      write();
      const after = this.#partRevs(station);
      for (const [i, [column]] of PART_COLUMNS.entries()) {
        if (before[i] !== null && after[i] !== null && before[i] === after[i]) continue;
        // (its profiles read one by one, not parsed whole: each read again of them)
        if (column === "profiles") for (const id of this.#profilesRead.get(station) ?? []) this.#env.cache.delete(K("profile", station, id));
        else this.#env.cache.delete(K(column, station));
        if (column === "profiled") this.#env.kept.wrote(profiled, () => this.overviewProfiled(station));
        this.#env.tell({ topic: `$overview-${column}`, station });
      }
      const now = this.#env.cache.get(key);
      if (now === was && now !== undefined) return;
      this.#env.tell({ topic: "$overview-fit", station });
      this.#env.kept.wrote(overview, () => (isObject(now) ? now : undefined));
    });
  }

  #usageWritten(station: string, write: () => void): void {
    this.#env.write(() => {
      const key = K("st", station, "usage");
      const usage = this.#env.kept.writing("station", [station], "usage");
      write();
      const now = this.#env.cache.get(key);
      this.#env.kept.wrote(usage, () => (isObject(now) ? now : undefined));
    });
  }

  /// At most `most` of a station's documents whose kind starts with `prefix`, the latest confirmed: the others go.
  boundStationDocs(station: string, prefix: string, most: number): void {
    const kinds = this.#env.sql.all("SELECT kind FROM station WHERE address = ? AND substr(kind, 1, ?) = ? ORDER BY confirmed DESC", [station, prefix.length, prefix]);
    for (const [kind] of kinds.slice(most)) this.dropStationDoc(station, String(kind), null);
  }

  /// Drops persisted station docs matching `prefix` across all stations (when `workspace === null`) or all stations of `workspace`.
  dropWorkspaceStationDocs(workspace: string | null, prefix: string): void {
    if (workspace === null) {
      const rows = this.#env.sql.all("SELECT address, kind FROM station WHERE substr(kind, 1, ?) = ?", [prefix.length, prefix]);
      for (const [address, kind] of rows) this.dropStationDoc(String(address), String(kind), null);
      return;
    }
    const wsPrefix = `${workspace}/`;
    const rows = this.#env.sql.all(
      "SELECT address, kind FROM station WHERE substr(address, 1, ?) = ? AND substr(kind, 1, ?) = ?",
      [wsPrefix.length, wsPrefix, prefix.length, prefix],
    );
    for (const [address, kind] of rows) this.dropStationDoc(String(address), String(kind), null);
  }

  slackApp(station: string, connect: string): J {
    return this.#doc(K("slack", station, connect), "SELECT json FROM slack_app WHERE station = ? AND connect = ?", [station, connect]);
  }

  putSlackApp(station: string, connect: string, value: J, confirmed: number | null): void {
    this.#putDoc(K("slack", station, connect), value, { table: "slack_app", keys: ["station", "connect"], of: [station, connect], confirmed }, { topic: "slackApp", station, connect });
  }

  draft(station: string, chat: string): J {
    return this.#doc(K("draft", station, chat), "SELECT json FROM draft WHERE station = ? AND chat = ?", [station, chat]);
  }

  putDraft(station: string, chat: string, value: J | undefined): void {
    const topic = { topic: "draft", station, chat };
    if (value === undefined) this.#dropDoc(K("draft", station, chat), "DELETE FROM draft WHERE station = ? AND chat = ?", [station, chat], topic);
    else this.#putDoc(K("draft", station, chat), value, { table: "draft", keys: ["station", "chat"], of: [station, chat] }, topic);
  }

  workspacePref(workspace: string, key: string): J {
    return this.#doc(K("wpref", workspace, key), "SELECT json FROM workspace_pref WHERE workspace = ? AND key = ?", [workspace, key]);
  }

  putWorkspacePref(workspace: string, key: string, value: J | undefined, topic: Topic | null = null): void {
    if (value === undefined) this.#dropDoc(K("wpref", workspace, key), "DELETE FROM workspace_pref WHERE workspace = ? AND key = ?", [workspace, key], topic);
    else {
      const applied = this.#putDoc(K("wpref", workspace, key), value, { table: "workspace_pref", keys: ["workspace", "key"], of: [workspace, key] }, topic);
      if (!applied && key === "presetRecords") throw new Error("presetRecords: not written");
    }
  }

  /// What this device did and its station has not confirmed (views/local.ts): every row of one of its tables.
  /// A row that cannot be read (broken JSON) is not of it: undefined, never what is written over it (`outboxAside`).
  locals(table: "outbox" | "pending" | "first" | "changing"): [string, string, J][] {
    const key = table === "outbox" ? "thread" : table === "pending" ? "key" : table === "first" ? "session" : "id";
    return this.#env.sql.all(`SELECT station, ${key}, json FROM ${table} ORDER BY station, ${key}`).map((r) => [String(r[0]), String(r[1]), readable(r[2])]);
  }

  putLocal(table: "outbox" | "pending" | "first" | "changing", station: string, key: string, value: J | undefined): void {
    this.#env.write(() => {
      const column = table === "outbox" ? "thread" : table === "pending" ? "key" : table === "first" ? "session" : "id";
      const k: SqlValue = table === "outbox" || table === "changing" ? Number(key) : key;
      if (table === "outbox") this.#outboxAside(station, k);
      if (value === undefined) this.#env.run(`DELETE FROM ${table} WHERE station = ? AND ${column} = ?`, [station, k]);
      else if (table === "pending") this.#env.run("INSERT OR REPLACE INTO pending (key, station, json) VALUES (?, ?, ?)", [key, station, JSON.stringify(value)]);
      else this.#env.run(`INSERT OR REPLACE INTO ${table} (station, ${column}, json) VALUES (?, ?, ?)`, [station, k, JSON.stringify(value)]);
    });
  }

  /// Before a thread's outbox row is written (put or deleted), it is read again: where it cannot be read as the list the
  /// cores write (broken JSON, or another shape, a lone object too, which no core writes), its text is set aside whole in
  /// `meta` (`outboxAsideKey`), where nothing sends it and nothing writes over it, so a message sent after it is kept
  /// beside it, not in its place (`outbox_kept.pion`).
  #outboxAside(station: string, thread: SqlValue): void {
    const row = this.#env.sql.all("SELECT station, thread, json FROM outbox WHERE station = ? AND thread = ?", [station, thread])[0];
    if (row === undefined || typeof row[2] !== "string" || Array.isArray(readable(row[2]))) return;
    this.#env.run("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", [outboxAsideKey(station, Number(thread), row[2]), row[2]]);
  }

  #doc(key: string, select: string, params: SqlValue[]): J {
    if (this.#env.cache.has(key)) return this.#env.cache.get(key) ?? undefined;
    const row = this.#env.sql.all(select, params)[0];
    const value = row ? frozen(parse(row[0])) : undefined;
    this.#env.cache.set(key, value ?? null);
    return value;
  }

  /// A document put (`doc`: its table, the columns of its key and their values, and when its source confirmed it where
  /// the table keeps that, null where it did not now), `around` the write where one is given (what its triggers make
  /// beside it: #overviewWritten). Whether it is the same as the one held is SQLite's to say, by a number: no document's
  /// text comes back to be compared. The same: only when it was confirmed changes. Another, or none held: it is put,
  /// kept in the cache as it is, and told.
  #putDoc(key: string, value: J, doc: Doc, topic: Topic | null, around?: (put: () => void) => void, cache = true, reuseFrozen = false, keep?: (held: J) => void): boolean {
    let applied = false;
    this.#env.write(() => {
      const json = JSON.stringify(value);
      const where = doc.keys.map((c) => `${c} = ?`).join(" AND ");
      // A cached miss can also mean JSON null. Check the stored shape in the existing comparison,
      // inside the write transaction, even if the cached object predates damage to the row.
      const presets = doc.table === "workspace_pref" && doc.of[1] === "presetRecords";
      const shape = presets ? ", CASE WHEN json_valid(json) THEN json_type(json) END" : "";
      const same = doc.confirmed === undefined
        ? this.#env.sql.all(`SELECT json = ?${shape} FROM ${doc.table} WHERE ${where}`, [json, ...doc.of])[0]
        : this.#env.sql.all(`SELECT json = ?, confirmed FROM ${doc.table} WHERE ${where}`, [json, ...doc.of])[0];
      if (presets && same && same[1] !== "object") return;
      if (same?.[0] === 1) {
        if (doc.confirmed !== undefined && doc.confirmed !== null && same[1] !== doc.confirmed) this.#env.run(`UPDATE ${doc.table} SET confirmed = ? WHERE ${where}`, [doc.confirmed, ...doc.of]);
        if (!cache) this.#env.cache.delete(key);
        applied = true;
        return;
      }
      const columns = [...doc.keys, "json", ...(doc.confirmed === undefined ? [] : ["confirmed"])];
      const values = [...doc.of, json, ...(doc.confirmed === undefined ? [] : [doc.confirmed])];
      const put = () => {
        this.#env.run(
          doc.confirmed === undefined
            // (a workspace's value kept in place: a station's cursor is written with every burst of its events, and
            // REPLACE would write its row's index again each time)
            ? doc.table === "workspace_pref"
              ? `INSERT INTO ${doc.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${doc.keys.join(", ")}) DO UPDATE SET json = excluded.json`
              : `INSERT OR REPLACE INTO ${doc.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
            : `INSERT INTO ${doc.table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${doc.keys.join(", ")}) DO UPDATE SET json = excluded.json, confirmed = coalesce(excluded.confirmed, confirmed)`,
          values,
        );
        const held = cache || keep ? frozen(reuseFrozen ? value : JSON.parse(json)) : undefined;
        keep?.(held);
        if (cache) this.#env.cache.set(key, held);
        else this.#env.cache.delete(key);
        if (topic) this.#env.tell(topic);
        applied = true;
      };
      if (around === undefined) put();
      else around(put);
    });
    return applied;
  }

  #dropDoc(key: string, del: string, params: SqlValue[], topic: Topic | null): void {
    this.#env.write(() => {
      if (this.#env.run(del, params) > 0 && topic) this.#env.tell(topic);
      this.#env.cache.set(key, null);
    });
  }
}

/// A kept document, or undefined where it is not JSON.
function readable(text: SqlValue): J {
  try {
    return parse(text);
  } catch {
    return undefined;
  }
}

/// Where the text of an outbox row that could not be read is kept (`outbox_kept.pion` `outbox_aside_key`): by its
/// station, its thread and its text's SHA-256, so the same text set aside twice is kept once and another never takes its
/// place.
export function outboxAsideKey(station: string, thread: number, raw: string): string {
  return `outbox-aside:${station}:${thread}:${hex(sha256(utf8(raw))).slice(0, 16)}`;
}
