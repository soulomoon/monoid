// The account keeps the old table live until the last batch and the switch have committed.
// gen-maint.mjs shares this SQL with store/md_layout.pion, including the on-disk cursor.
import type { Sql } from "../host.ts";

const columns = "(station TEXT NOT NULL, key TEXT NOT NULL, of TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, key))";
const used = "(used, station, key, size)";
const owner = "(station, of, key, size)";
const indexes = `CREATE INDEX IF NOT EXISTS md_kept_used ON md_kept ${used}; CREATE INDEX IF NOT EXISTS md_kept_of ON md_kept ${owner};`;
const mirror = `INSERT INTO md_kept_v2 VALUES (new.station, new.key, new.of, new.size, new.used, new.json)
  ON CONFLICT(station, key) DO UPDATE SET of = excluded.of, size = excluded.size, used = excluded.used, json = excluded.json;`;
const remove = "DELETE FROM md_kept_v2 WHERE station = old.station AND key = old.key";
const page = "SELECT station, key, size FROM md_kept WHERE ";
const copy = "INSERT OR IGNORE INTO md_kept_v2 SELECT station, key, of, size, used, json FROM md_kept WHERE ";
const after = "(station, key) > (?, ?)";
const through = "(station, key) <= (?, ?)";

export const MD_LAYOUT = {
  MD_TABLE: `CREATE TABLE IF NOT EXISTS md_kept ${columns}; ${indexes}`,
  MD_USED_COLUMNS: used,
  MD_OWNER_COLUMNS: owner,
  MD_REINDEX: `DROP INDEX IF EXISTS md_kept_used; DROP INDEX IF EXISTS md_kept_of; ${indexes}`,
  MD_ANY: "SELECT 1 FROM md_kept WHERE station >= '' LIMIT 1",
  MD_COUNTS: "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('log_bytes', 'log_bytes_done')",
  MD_START: `CREATE TABLE md_kept_v2 ${columns};
    CREATE TRIGGER md_copy_put AFTER INSERT ON md_kept BEGIN ${mirror} END;
    CREATE TRIGGER md_copy_set AFTER UPDATE ON md_kept BEGIN
      ${remove} AND (old.station <> new.station OR old.key <> new.key);
      ${mirror} END;
    CREATE TRIGGER md_copy_drop AFTER DELETE ON md_kept BEGIN ${remove}; END;
    INSERT INTO meta (key, value) VALUES ('md_kept_copy', '[]');`,
  MD_CURSOR: "SELECT json_array_length(value), json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM meta WHERE key = 'md_kept_copy'",
  MD_FIRST: page + "station >= '' ORDER BY station, key LIMIT ?",
  MD_NEXT: page + after + " ORDER BY station, key LIMIT ?",
  MD_COPY_FIRST: copy + through + " ORDER BY station, key",
  MD_COPY_NEXT: copy + after + " AND " + through + " ORDER BY station, key",
  MD_ADVANCE: "UPDATE meta SET value = json_array(?, ?) WHERE key = 'md_kept_copy'",
  MD_READY: "UPDATE meta SET value = '[null]' WHERE key = 'md_kept_copy'",
  MD_SWITCH: `DROP TABLE md_kept; ALTER TABLE md_kept_v2 RENAME TO md_kept; ${indexes} DELETE FROM meta WHERE key = 'md_kept_copy';`,
};

export function mdLayout(tables: ReadonlyMap<string, string>, idx: ReadonlyMap<string, string>): "copy" | "index" | null {
  const table = tables.get("md_kept");
  if (!table) return null;
  if (/WITHOUT\s+ROWID/i.test(table)) return "copy";
  return idx.get("md_kept_used")?.endsWith(used) && idx.get("md_kept_of")?.endsWith(owner) ? null : "index";
}

// No marker before setup. [] starts a copy, [station, key] resumes it, [null] allows the switch.
// Pages read keys and the kept size column, never json. A single oversized tree must still make progress.
export function copyMdPart(sql: Sql, n: number, empty: () => void): boolean {
  const cur = sql.all(MD_LAYOUT.MD_CURSOR)[0];
  if (!cur) {
    if (sql.all(MD_LAYOUT.MD_ANY).length === 0) {
      empty();
      return false;
    }
    sql.exec(MD_LAYOUT.MD_START);
    return true;
  }
  if (cur[0] === 1) return false;
  const start = cur[0] === 2 ? [cur[1]!, cur[2]!] : [];
  const rows = sql.all(start.length ? MD_LAYOUT.MD_NEXT : MD_LAYOUT.MD_FIRST, [...start, n]);
  if (!rows.length) {
    sql.exec(MD_LAYOUT.MD_READY);
    return false;
  }
  let bytes = 0;
  let last = rows[0]!;
  for (const row of rows) {
    bytes += Number(row[2]);
    if (bytes > 128 * 1024) break;
    last = row;
  }
  const end = [last[0]!, last[1]!];
  sql.run(start.length ? MD_LAYOUT.MD_COPY_NEXT : MD_LAYOUT.MD_COPY_FIRST, [...start, ...end]);
  sql.run(MD_LAYOUT.MD_ADVANCE, end);
  return true;
}
