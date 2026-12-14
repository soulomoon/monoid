// Whether anything writes a table whose rows are counted in `log_bytes` (src/db/schema.ts `LOG_CURSOR_TABLES`, read
// from there) with `INSERT OR IGNORE` or `ON CONFLICT … DO NOTHING`. Each has a BEFORE INSERT trigger
// (`log_bytes_<table>_was`) taking the row it replaces off the count, and an insert ignored as its key is there still
// runs it while the AFTER INSERT trigger that adds the new row back never does: the count falls by the kept row's
// length for good, and what is kept is said smaller (`cache.usage`, the room). Keep a row that is there by reading it
// first, or with `INSERT … SELECT … WHERE NOT EXISTS (…)` (no row inserted, no trigger run). Such an insert into a
// table named by a value (`${table}`) carries `uncounted:` and why on its line or the one before. Every table with a
// BEFORE INSERT trigger is in `LOG_CURSOR_TABLES` (test/maintenance.test.ts, on real SQLite).
// pion/client-core/scripts/check-structure.mjs (rule 11) holds the Pion core to the same, of store's `log_cursor_tables`.
//
//   node scripts/counted-writes.ts [--check] [--self-test]
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/// `LOG_CURSOR_TABLES`' tables, as schema.ts writes them; null where it is not found.
export function logTablesOf(schema: string): string[] | null {
  const m = /export const LOG_CURSOR_TABLES\b[^=]*=\s*\[([\s\S]*?)\];/.exec(schema.replace(/\/\/.*$/gm, ""));
  return m === null ? null : [...m[1]!.matchAll(/\[\s*"([^"]+)"/g)].map((x) => x[1]!);
}

const NAMED_BY_VALUE = /(?:\$\{|["'`]\s*\+)/.source;

/// The lines of `text` (comment lines not read) where an insert into one of `tables` skipping a row begins, or one
/// into a table named by a value with no `uncounted:` reason.
export function skips(text: string, tables: readonly string[]): number[] {
  const lines = text.split("\n");
  // (a comment not read: whole lines' and what ends one)
  const code = lines.map((l) => (/^\s*(\*|\/\*)/.test(l) ? "" : l.replace(/\/\/.*$/, ""))).join("\n");
  const names = tables.join("|");
  const at = (index: number) => code.slice(0, index).split("\n").length;
  const found: number[] = [];
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s+(?:${names})\\b`, "gi"),
    new RegExp(`\\bINTO\\s+(?:${names})\\b[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) for (const m of code.matchAll(re)) found.push(at(m.index));
  for (const re of [
    new RegExp(`\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\s*${NAMED_BY_VALUE}`, "gi"),
    new RegExp(`\\bINTO\\s*${NAMED_BY_VALUE}[^;]{0,400}?\\bON\\s+CONFLICT\\b[^;]{0,200}?\\bDO\\s+NOTHING\\b`, "gi"),
  ]) {
    for (const m of code.matchAll(re)) {
      const line = at(m.index);
      if (!/uncounted:/.test(lines[line - 1]!) && !(line > 1 && /uncounted:/.test(lines[line - 2]!))) found.push(line);
    }
  }
  return found.sort((a, b) => a - b);
}

/// pion/client-core store's `log_cursor_tables`' tables (transcript_room.pion), which are `LOG_CURSOR_TABLES`'; null
/// where not found.
export function storeTablesOf(pion: string): string[] | null {
  const m = /fn log_cursor_tables\(\)[^{]*\{\s*\[([^\]]*)\]/.exec(pion.replace(/\/\/.*$/gm, ""));
  return m === null ? null : [...m[1]!.matchAll(/\(\s*"([^"]+)"/g)].map((x) => x[1]!);
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

export function found(): string[] {
  const tables = logTablesOf(readFileSync(join(ROOT, "src", "db", "schema.ts"), "utf8"));
  if (tables === null) return ["src/db/schema.ts: `LOG_CURSOR_TABLES` not found"];
  // (held to the Pion core's list here too: a change to schema.ts alone runs no check of pion/)
  const store = storeTablesOf(readFileSync(join(ROOT, "..", "..", "pion", "client-core", "packages", "store", "src", "transcript_room.pion"), "utf8"));
  if (store === null || store.join() !== tables.join()) return [`src/db/schema.ts: LOG_CURSOR_TABLES [${tables.join(", ")}] is not pion/client-core store's log_cursor_tables [${(store ?? []).join(", ")}]`];
  const out: string[] = [];
  for (const path of files(join(ROOT, "src"))) {
    for (const line of skips(readFileSync(path, "utf8"), tables)) {
      out.push(`${relative(ROOT, path)}:${line}: an insert that skips a row already there, into a table counted in log_bytes (${tables.join(", ")}) or one named by a value with no \`uncounted:\` reason, runs its BEFORE INSERT trigger alone, taking the kept row off the count; read it first or insert WHERE NOT EXISTS`);
    }
  }
  return out;
}

function selfTest(): void {
  const LT = ["entry", "transcript", "md_kept"];
  assert.deepEqual(skips('sql.run("INSERT OR IGNORE INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)")', LT), [1]);
  assert.deepEqual(skips('x\nsql.run("insert or ignore into transcript (a) VALUES (?)")', LT), [2], "any case");
  assert.deepEqual(skips('sql.run("INSERT OR IGNORE INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, ?, ?, ?, ?)")', LT), [1], "md_kept");
  assert.deepEqual(skips('`INSERT INTO entry (a) VALUES (?)\n ON CONFLICT (a) DO NOTHING`', LT), [1], "DO NOTHING over lines");
  assert.deepEqual(skips('"INSERT OR IGNORE INTO thread (a) VALUES (?)"', LT), [], "a table not counted");
  assert.deepEqual(skips('"INSERT OR IGNORE INTO thread (a) VALUES (?)"', [...LT, "thread"]), [1], "held as soon as the list names it");
  assert.deepEqual(skips('"INSERT OR IGNORE INTO entry_seen (a) VALUES (?)"', LT), [], "another table");
  assert.deepEqual(skips('"INSERT INTO entry (a) SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM entry WHERE a = ?1)"', LT), [], "WHERE NOT EXISTS");
  assert.deepEqual(skips('"INSERT INTO entry (a) VALUES (?) ON CONFLICT (a) DO UPDATE SET b = 1"', LT), [], "DO UPDATE");
  assert.deepEqual(skips("  // INSERT OR IGNORE INTO entry was what it did", LT), [], "a comment");
  assert.deepEqual(skips("sql.run(`INSERT OR IGNORE INTO ${table} (a) VALUES (?)`)", LT), [1], "a table named by a value");
  assert.deepEqual(skips("sql.run(`INSERT OR IGNORE INTO ${table} (a) VALUES (?)`); // uncounted: drafts alone", LT), [], "with its reason");
  assert.deepEqual(skips("// uncounted: drafts alone\nsql.run(`INSERT OR IGNORE INTO ${table} (a)`)", LT), [], "its reason on the line before");
  assert.deepEqual(logTablesOf('export const LOG_CURSOR_TABLES: readonly (readonly [string, string, string])[] = [\n  ["entry", "thread", "n"],\n  ["transcript", "session", "i"],\n  ["md_kept", "of", "key"],\n];'), LT);
  assert.deepEqual(skips("sql.run('INSERT OR IGNORE INTO ' + table + ' (a)')", LT), [1], "a table named by a value in single quotes");
  assert.deepEqual(skips("sql.run(`INSERT OR IGNORE INTO ` + table + ` (a)`)", LT), [1], "in backquotes");
  assert.deepEqual(skips("sql.run(q); // was INSERT OR IGNORE INTO entry", LT), [], "a comment ending a line");
  assert.deepEqual(logTablesOf('export const LOG_CURSOR_TABLES = [\n  // note: x\n  ["entry", "thread", "n"],\n];'), ["entry"], "a comment in the list");
  assert.deepEqual(storeTablesOf('pub fn log_cursor_tables() -> Array[(String, String, String)] {\n  [("entry", "thread", "n"), ("transcript", "session", "i"), ("md_kept", "of", "key")]\n}'), LT);
  assert.equal(logTablesOf("export const X = 1;"), null);
  console.log("counted-writes self-test: ok");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--self-test")) selfTest();
  else {
    const refused = found();
    for (const r of refused) console.log(r);
    if (process.argv.includes("--check") && refused.length > 0) process.exit(1);
  }
}
