// The sparse set of entries that may contribute to a chat's links or media.
import type { Sql, SqlValue } from "../host.ts";
import { schemaStep, type SchemaSnapshot } from "./schema.ts";

export const ENTRY_THING_FILL_KEY = "entry_thing_fill";
const pred = (json: string) => `json_array_length(${json}, '$.attachments') > 0 OR instr(COALESCE(json_extract(${json}, '$.text'), ''), '://') > 0 OR json_extract(${json}, '$.kind') = 'edit'`;
export const ENTRY_THING_PRED = pred("json");
export const ENTRY_THING_TABLE = "CREATE TABLE IF NOT EXISTS entry_thing (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID";
// REPLACE can remove the destination row without firing its DELETE trigger.
const del = (row: "old" | "new") => `DELETE FROM entry_thing WHERE station = ${row}.station AND thread = ${row}.thread AND n = ${row}.n`;
const put = `INSERT OR IGNORE INTO entry_thing (station, thread, n) SELECT new.station, new.thread, new.n WHERE ${pred("new.json")}`;
export const entryThingTriggers = [
  ["entry_thing_put", `CREATE TRIGGER entry_thing_put AFTER INSERT ON entry BEGIN ${del("new")}; ${put}; END`],
  ["entry_thing_set", `CREATE TRIGGER entry_thing_set AFTER UPDATE OF station, thread, n, json ON entry BEGIN ${del("old")}; ${del("new")}; ${put}; END`],
  ["entry_thing_drop", `CREATE TRIGGER entry_thing_drop AFTER DELETE ON entry BEGIN ${del("old")}; END`],
] as const;
export const ENTRY_THING_ROWS = `SELECT e.n, e.json FROM entry_thing AS t CROSS JOIN entry AS e ON e.station = t.station AND e.thread = t.thread AND e.n = t.n WHERE t.station = ? AND t.thread = ? AND t.n BETWEEN ? AND ? AND (${pred("e.json")}) ORDER BY t.n`;

export function openEntryThings(sql: Sql, snap: SchemaSnapshot, readOnly: boolean, pending: boolean): boolean {
  const table = snap.tables.get("entry_thing");
  const tableMatches = table === ENTRY_THING_TABLE.replace(" IF NOT EXISTS", "");
  const changed = entryThingTriggers.filter(([name, ddl]) => snap.triggers.get(name) !== ddl);
  if (tableMatches && !changed.length) return !pending;
  if (readOnly) return false;
  return schemaStep(sql, () => {
    if (!tableMatches) {
      if (table !== undefined) sql.exec("DROP TABLE entry_thing");
      sql.exec(ENTRY_THING_TABLE);
    }
    for (const [name, ddl] of changed) {
      if (snap.triggers.has(name)) sql.exec(`DROP TRIGGER ${name}`);
      sql.exec(ddl);
    }
    const empty = !sql.all("SELECT 1 FROM entry WHERE station >= '' LIMIT 1").length;
    if (empty) {
      if (pending) sql.run("DELETE FROM meta WHERE key = ?", [ENTRY_THING_FILL_KEY]);
    } else {
      sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')", [ENTRY_THING_FILL_KEY]);
    }
    return empty;
  });
}

// Called inside the maintenance transaction. The page and its checkpoint commit together.
export function entryThingStep(sql: Sql, n: number, indexed: boolean): boolean {
  const raw = sql.all("SELECT value FROM meta WHERE key = ?", [ENTRY_THING_FILL_KEY])[0]?.[0];
  if (raw === undefined) {
    if (indexed) sql.exec("DROP INDEX IF EXISTS entry_things");
    return false;
  }
  const after: SqlValue[] = raw === "1" ? [] : JSON.parse(String(raw));
  const source = indexed ? "entry INDEXED BY entry_things" : "entry";
  const lower = after.length ? "(station, thread, n) > (?, ?, ?)" : "station >= ''";
  const filter = ` AND (${ENTRY_THING_PRED})`;
  const page = sql.all(`SELECT station, thread, n FROM ${source} WHERE ${lower}${indexed ? filter : ""} ORDER BY station, thread, n LIMIT ?`, [...after, n]);
  const end = page.at(-1);
  if (end) {
    const range = lower + " AND (station, thread, n) <= (?, ?, ?)";
    const bounds = [...after, ...end];
    if (!indexed) sql.run(`DELETE FROM entry_thing WHERE ${range}`, bounds);
    sql.run(`INSERT OR IGNORE INTO entry_thing SELECT station, thread, n FROM ${source} WHERE ${range}${filter}`, bounds);
    if (page.length === n) {
      sql.run("UPDATE meta SET value = ? WHERE key = ?", [JSON.stringify(end), ENTRY_THING_FILL_KEY]);
      return true;
    }
  }
  sql.run("DELETE FROM meta WHERE key = ?", [ENTRY_THING_FILL_KEY]);
  sql.exec("DROP INDEX IF EXISTS entry_things");
  return false;
}
