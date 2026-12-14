import type { SqlRow, SqlValue } from "../host.ts";

// SQLite statements shared with store/chat_tag.pion and chat_filter.pion through gen-maint.mjs.
// Keep the bucket key and the contribution of one chat identical for inserts, updates and the rebuild.
export const CHAT_COUNTS_REMAKE = "chat_counts_rebuild";
export const countsTable = `CREATE TABLE IF NOT EXISTS chat_counts (
  station TEXT NOT NULL,
  project TEXT NOT NULL,
  project_null INTEGER NOT NULL,
  mine INTEGER NOT NULL,
  hidden INTEGER NOT NULL,
  watched INTEGER NOT NULL,
  unread INTEGER NOT NULL,
  n INTEGER NOT NULL,
  run INTEGER NOT NULL,
  group_run INTEGER NOT NULL,
  asks INTEGER NOT NULL,
  done INTEGER NOT NULL,
  alert INTEGER NOT NULL,
  waiting INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (station, project, project_null, mine, hidden, watched, unread)
) WITHOUT ROWID;`;

const keys = ["station", "project", "project_null", "mine", "hidden", "watched", "unread"];
const metrics = ["n", "run", "group_run", "asks", "done", "alert", "waiting", "active"];
const listed = (r: string) => `${r}.archived = 0 AND coalesce(${r}.led, 0) = 0`;
const bucket = (r: string) => [
  `${r}.station`, `coalesce(${r}.project, '')`, `(${r}.project IS NULL)`, `coalesce(${r}.mine = 1, 0)`,
  `(coalesce(${r}.hidden, 0) = 1)`, `coalesce(${r}.watched = 1, 0)`, `coalesce(${r}.unread = 1, 0)`,
];
const values = (r: string) => [
  "1", `(${r}.state IS 'run')`, `(CASE WHEN ${r}.state IS NOT NULL THEN ${r}.state IS 'run' ELSE coalesce(${r}.running, 0) = 1 END)`,
  `coalesce(${r}.asks = 1, 0)`, `(${r}.tone IS 'done')`, `(${r}.tone IS 'alert')`, `coalesce(${r}.waiting = 1, 0)`,
  `(CASE WHEN ${r}.state IS NOT NULL OR coalesce(${r}.asks, 0) = 1 OR ${r}.pinned_at IS NOT NULL THEN 1 ELSE 0 END)`,
];
const contribution = (r: string) => [`(${listed(r)})`, ...bucket(r), ...values(r).slice(1)].join(", ");
const changed = `(${contribution("old")}) IS NOT (${contribution("new")})`;
const insert = `INSERT INTO chat_counts (${[...keys, ...metrics].join(", ")})`;
const increment = `ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${metrics.map((m) => `${m} = ${m} + excluded.${m}`).join(", ")}`;
export const refillCounts = `${insert}
SELECT ${[...bucket("c"), ...values("c")].join(", ")}
FROM chat AS c WHERE ${listed("c")}
${increment}`;

const oldKey = keys.map((k, i) => `${k} = ${bucket("old")[i]}`).join(" AND ");
const remove = (guard: string) => `UPDATE chat_counts SET ${metrics.map((m, i) => `${m} = ${m} - ${values("old")[i]}`).join(", ")}
        WHERE ${guard}${oldKey};
        DELETE FROM chat_counts WHERE ${guard}${oldKey} AND n <= 0;`;
const add = (guard: string) => `${insert}
        SELECT ${[...bucket("new"), ...values("new")].join(", ")} WHERE ${guard}${listed("new")}
        ${increment};`;
const move = (guard: string) => `${remove(guard + listed("old") + " AND ")}
        ${add(guard)}`;

// Even with recursive_triggers off, the inner UPDATE in chat_made_set fires chat_counts_set.
// Apply only the outer statement's explicit column changes here, before that UPDATE derives the final values.
export const countsBeforeDerive = move(`${changed} AND `);
export const countsTriggers: [string, string][] = [
  ["chat_counts_put", `CREATE TRIGGER chat_counts_put AFTER INSERT ON chat WHEN ${listed("new")}
      BEGIN
        ${add("")}
      END`],
  ["chat_counts_set", `CREATE TRIGGER chat_counts_set AFTER UPDATE OF station, archived, led, project, mine, hidden, watched, unread, state, running, asks, tone, waiting, pinned_at ON chat
      WHEN (old.made IS NOT new.made OR old.json IS new.json) AND ${changed}
      BEGIN
        ${move("")}
      END`],
  ["chat_counts_drop", `CREATE TRIGGER chat_counts_drop AFTER DELETE ON chat WHEN ${listed("old")}
      BEGIN
        ${remove("")}
      END`],
];

export const oldMadeStart = `CREATE TRIGGER chat_made_set AFTER UPDATE OF json ON chat
      WHEN old.made IS new.made
      BEGIN`;
export const madeStart = `CREATE TRIGGER chat_made_set AFTER UPDATE OF json ON chat
      WHEN old.made IS new.made AND old.json IS NOT new.json
      BEGIN
        ${countsBeforeDerive}`;

// Both cores bind stations, mine, hidden, watching, project mode, project and unread.
const project = "(CASE WHEN b.project_null THEN NULL ELSE b.project END)";
const visible = (r: string) => `(?2 = 0 OR ${r}.mine = 1) AND (?3 = 2 OR coalesce(${r}.hidden, 0) = ?3)
    AND (?4 = 0 OR ${r}.watched = 1) AND (?7 = 0 OR ${r}.unread = 1)`;
const matching = (raw: boolean) => {
  const r = raw ? "c" : "b";
  return `${r}.station IN (SELECT value FROM json_each(?1)) AND ${visible(r)}
    AND (?5 = 0 OR (?5 = 1 AND coalesce(${r}.project, '') = '') OR (?5 = 2 AND ${raw ? "" : "b.project_null = 0 AND "}${r}.project = ?6))`;
};
// Each side starts at the overlay key. The same row can appear on both sides.
const point = (kind: "thread" | "session") => {
  const key = "substr(k.value, instr(k.value, char(1)) + 1)";
  return `SELECT CAST(c.rowid AS TEXT), c.station, c.project, ${values("c").slice(1, 6).join(", ")}, c.last_active, ${values("c")[7]}
  FROM json_each(?${kind === "thread" ? 8 : 9}) AS k CROSS JOIN chat AS c INDEXED BY chat_${kind}
  WHERE c.station = substr(k.value, 1, instr(k.value, char(1)) - 1)
    AND c.${kind} = ${kind === "thread" ? `CAST(${key} AS INTEGER)` : key}
    AND ${listed("c")} AND ${matching(true)}`;
};
export const overlayRows = `${point("thread")} UNION ALL ${point("session")}`;
export const overlayLatest = `SELECT l.last_active FROM chat AS l INDEXED BY chat_group
    WHERE l.station = ?1 AND ${listed("l")} AND l.project IS ?5 AND ${visible("l")}
      AND l.rowid NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?6))
    ORDER BY l.last_active DESC LIMIT 1`;
const latest = (filter: string) => `(SELECT l.last_active FROM chat AS l INDEXED BY chat_group
    WHERE l.station = b.station AND ${listed("l")} AND l.project IS ${project}
      AND ${filter}
    ORDER BY l.last_active DESC LIMIT 1)`;

export function projectCounts(pion: boolean): string {
  return `SELECT ${pion ? "" : "b.station, "}${project}, b.n, b.run, ${latest("coalesce(l.hidden, 0) = 0")},
    b.alert, b.asks, b.done, b.waiting${pion ? ", b.station" : ""}
  FROM (
    SELECT station, project, project_null, sum(n) AS n, sum(${pion ? "group_run" : "run"}) AS run,
      sum(alert) AS alert, sum(asks) AS asks, sum(done) AS done, sum(waiting) AS waiting
    FROM chat_counts WHERE station IN (SELECT value FROM json_each(?1)) AND hidden = 0
    GROUP BY station, project, project_null
  ) AS b`;
}

export function listCounts(pion: boolean, groups: boolean, withLatest: boolean): string {
  const run = pion && groups ? "group_run" : "run";
  const source = `FROM chat_counts AS b WHERE ${matching(false)}`;
  if (!groups) {
    if (pion) return `SELECT b.station, sum(b.n), sum(b.run) ${source} GROUP BY b.station`;
    return `SELECT b.station, sum(b.n), sum(b.run) > 0, sum(b.run) ${source} GROUP BY b.station`;
  }
  const grouped = `${source} GROUP BY b.station, b.project, b.project_null`;
  if (!withLatest) return `SELECT b.station, ${project}, sum(b.n), sum(b.${run}), sum(b.asks), sum(b.done), sum(b.alert), sum(b.active) ${grouped}`;
  const cols = `b.station, ${project}, b.n, b.run, b.asks, b.done, ${latest(visible("l"))}, b.alert, b.active`;
  const projects = `FROM (
    SELECT b.station, b.project, b.project_null, sum(b.n) AS n, sum(b.${run}) AS run,
      sum(b.asks) AS asks, sum(b.done) AS done, sum(b.alert) AS alert, sum(b.active) AS active ${grouped}
  ) AS b`;
  if (pion) return `SELECT json_group_array(json_array(${cols})) ${projects}`;
  return `SELECT ${cols} ${projects}`;
}

// Only the rows of this answer are mutable. Group keys retain the distinction between NULL and "".
export function countRows(all: (q: string, args: SqlValue[]) => SqlRow[], statement: string, args: SqlValue[]): SqlRow[] {
  const rows = all(statement, args.slice(0, 7));
  // The bucket key orders "" before NULL. The legacy GROUP BY project returns NULL first.
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!, prev = rows[i - 1]!;
    if (row[0] === prev[0] && row[1] === null && prev[1] === "") {
      rows[i] = prev;
      rows[i - 1] = row;
    }
  }
  if (args.length <= 7 || rows.length === 0) return rows;
  const groups = rows[0]!.length !== 4;
  const key = (station: SqlValue, name: SqlValue) => groups ? JSON.stringify([station, name]) : String(station);
  const byKey = new Map(rows.map((r) => [key(r[0]!, r[1]!), r]));
  const seen = new Set<string>();
  const seek = new Map<SqlRow, string[]>();
  for (const c of all(overlayRows, args)) {
    const id = String(c[0]);
    if (seen.has(id)) continue;
    seen.add(id);
    const r = byKey.get(key(c[1]!, c[2]!));
    if (!r) continue;
    if (!groups) {
      r[1] = Number(r[1]) - 1;
      r[3] = Number(r[3]) - Number(c[3]);
      r[2] = Number(r[3] > 0);
      continue;
    }
    r[2] = Number(r[2]) - 1;
    r[3] = Number(r[3]) - Number(c[3]);
    r[4] = Number(r[4]) - Number(c[5]);
    r[5] = Number(r[5]) - Number(c[6]);
    const hasLatest = r.length === 9;
    r[hasLatest ? 7 : 6] = Number(r[hasLatest ? 7 : 6]) - Number(c[7]);
    r[r.length - 1] = Number(r[r.length - 1]) - Number(c[9]);
    if (hasLatest) {
      let ids = seek.get(r);
      if (!ids) seek.set(r, (ids = []));
      ids.push(id);
    }
  }
  for (const [r, ids] of seek) {
    if (r[2] === 0) continue;
    const latest = all(overlayLatest, [r[0]!, args[1]!, args[2]!, args[3]!, r[1]!, JSON.stringify(ids), args[6]!]);
    if (latest.length > 0) r[6] = latest[0]![0]!;
  }
  return rows.filter((r) => r[groups ? 2 : 1] !== 0);
}
